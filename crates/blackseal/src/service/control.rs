use std::{collections::VecDeque, time::Duration};

use serde_json::{Value, json};

use super::{Answer, Desk, Outcome, chatty, fail, text, text as field};
use crate::{clock::Timer, limits::float, store::truthy, text::units, workspace};

const GRANT: Duration = Duration::from_mins(10);
const PREVIEW_CHARS: usize = 12_000;

struct Access {
    grant: u64,
    agent: Option<String>,
    until: i64,
    expiry: Timer,
}

struct Use {
    agent: String,
    job: Option<u64>,
    grant: Option<u64>,
}

#[derive(Default)]
pub(super) struct Control {
    access: Option<Access>,
    waiting: VecDeque<(Use, Value, Answer)>,
    busy: bool,
}

impl Desk {
    pub(super) fn revoke(&mut self) {
        if let Some(access) = self.control.access.take() {
            self.cancel(Some(access.expiry));
            self.sync();
        }
    }

    pub(super) fn access(&self) -> Value {
        self.control
            .access
            .as_ref()
            .filter(|access| self.now < access.until)
            .map_or_default(|access| {
                let scope = if access.agent.is_some() {
                    "agent"
                } else {
                    "organization"
                };
                json!({ "agent": access.agent, "scope": scope, "until": access.until })
            })
    }

    pub(super) fn grant(&mut self, args: &Value) -> Outcome<()> {
        let agent = if truthy(args.get("all")) {
            None
        } else {
            let id = text(args, "agent");
            if !chatty(self.agent(id)?) {
                return fail("Mac control works with Claude, Codex and Gemini agents.");
            }
            Some(id.to_owned())
        };
        self.revoke();
        let grant = self.next();
        let expiry = self.after(GRANT, Self::revoke);
        self.control.access = Some(Access {
            grant,
            agent,
            until: self.now + i64::try_from(GRANT.as_millis()).unwrap_or_default(),
            expiry,
        });
        self.sync();
        Ok(())
    }

    pub(super) fn release_control(&mut self, agent: &str) {
        let held = self.control.access.as_ref();
        if held.is_some_and(|access| access.agent.as_deref() == Some(agent)) {
            self.revoke();
        }
    }

    fn allowed(&self, asked: &Use) -> bool {
        asked.grant.is_some()
            && self.control.access.as_ref().map(|access| access.grant) == asked.grant
            && workspace::permits(Some(&self.access()), &asked.agent, float(self.now))
            && (asked.job.is_none() || self.job(&asked.agent).map(|job| job.serial) == asked.job)
    }

    pub(super) fn use_control(
        &mut self,
        agent: &str,
        job: Option<u64>,
        args: Value,
        answer: Answer,
    ) {
        let asked = Use {
            agent: agent.to_owned(),
            job,
            grant: self.control.access.as_ref().map(|access| access.grant),
        };
        self.control.waiting.push_back((asked, args, answer));
        self.next_use();
    }

    fn next_use(&mut self) {
        if self.control.busy {
            return;
        }
        let Some((asked, args, answer)) = self.control.waiting.pop_front() else {
            return;
        };
        self.control.busy = true;
        self.perform(
            asked,
            &args,
            Box::new(|desk, result| {
                desk.control.busy = false;
                answer(desk, result);
                desk.next_use();
            }),
        );
    }

    fn perform(&mut self, asked: Use, args: &Value, answer: Answer) {
        if !self.allowed(&asked) {
            return answer(
                self,
                fail("Ask the user to turn on Mac control for you in Blackseal."),
            );
        }
        let reads = matches!(field(args, "action"), "apps" | "inspect");
        self.ask(
            "control",
            args,
            Box::new(move |desk, result| {
                let result = match result {
                    Ok(result) if desk.allowed(&asked) => result,
                    Ok(_) => return answer(desk, fail("Result withheld by Blackseal.")),
                    Err(fault) => return answer(desk, Err(fault)),
                };
                if reads {
                    desk.share(asked, result, answer);
                } else {
                    answer(desk, Ok(result));
                }
            }),
        );
    }

    fn share(&mut self, asked: Use, result: Value, answer: Answer) {
        let preview = result.to_string();
        if units(&preview) > PREVIEW_CHARS {
            return answer(
                self,
                fail("Narrow the filter to return fewer than 12,000 characters for local review."),
            );
        }
        let details = match self.agent(&asked.agent) {
            Ok(pane) => json!({
                "agent": asked.agent,
                "name": pane.get("name"),
                "provider": pane.get("provider"),
                "preview": preview,
            }),
            Err(fault) => return answer(self, Err(fault)),
        };
        self.ask(
            "share",
            &details,
            Box::new(move |desk, share| {
                let result = match share {
                    Ok(share) if truthy(Some(&share)) && desk.allowed(&asked) => Ok(result),
                    Ok(_) => fail("Result withheld by Blackseal."),
                    Err(fault) => Err(fault),
                };
                answer(desk, result);
            }),
        );
    }
}
