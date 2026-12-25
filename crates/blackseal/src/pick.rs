use std::{cmp::Reverse, io, sync::LazyLock};

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::{agents::folders_of, store::truthy, text, workspace::folder};

pub const ROUTER_TIMEOUT_MS: u64 = 20_000;

const LEADS: [&str; 2] = ["lead", "planner"];
const PLANNER: &str = r"(?-u:\b)(plan|roadmap|architect[0-9a-z_]*|coordinate|break (it |this )?down|scope|prioriti[sz]e|strategy)(?-u:\b)";
const SKILLS: [(&str, &str); 9] = [
    ("planner", PLANNER),
    ("lead", PLANNER),
    (
        "engineer",
        r"(?-u:\b)(fix|bug|build|implement|code|refactor|crash[0-9a-z_]*|patch|feature|wire up|migrate)(?-u:\b)",
    ),
    (
        "frontend",
        r"(?-u:\b)(ui|css|layout|design|page|button|animation|style|screen)(?-u:\b)",
    ),
    (
        "backend",
        r"(?-u:\b)(server|api|database|data|build|backend|daemon|endpoint|query)(?-u:\b)",
    ),
    (
        "reviewer",
        r"(?-u:\b)(review|audit|security|approve|diff|double[^\n\r\x{2028}\x{2029}]?check|look over)(?-u:\b)",
    ),
    (
        "tester",
        r"(?-u:\b)(test|tests|smoke|verify|reproduce|qa|regression)(?-u:\b)",
    ),
    (
        "writer",
        r"(?-u:\b)(write|docs?|readme|release notes?|changelog|copy|draft|rewrite)(?-u:\b)",
    ),
    (
        "researcher",
        r"(?-u:\b)(research|look up|compare|sources?|investigate|find out|summari[sz]e)(?-u:\b)",
    ),
];

static PATTERNS: LazyLock<Vec<(&str, Regex)>> = LazyLock::new(|| {
    SKILLS
        .iter()
        .filter_map(|(role, pattern)| Some((*role, Regex::new(pattern).ok()?)))
        .collect()
});

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Candidate {
    pub id: String,
    pub name: String,
    pub roles: Vec<String>,
    pub groups: Vec<String>,
    pub provider: String,
    pub model: Option<String>,
    pub tier: u8,
    pub folder: String,
    pub near: bool,
    pub busy: bool,
    pub full: bool,
    pub order: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Choice {
    pub id: String,
    pub why: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sure: Option<bool>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Reply {
    pub index: usize,
    pub why: String,
}

struct Ranked<'a> {
    agent: &'a Candidate,
    role: Option<&'a str>,
    lead: bool,
}

fn canonical(text: &str) -> String {
    text.chars()
        .map(|c| {
            let mut upper = c.to_uppercase();
            match (upper.next(), upper.next()) {
                (Some(one), None) if c.is_ascii() || !one.is_ascii() => one,
                _ => c,
            }
        })
        .collect()
}

fn word(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn places<'a>(hay: &'a str, needle: &'a str) -> impl Iterator<Item = (&'a str, &'a str)> {
    hay.char_indices()
        .map(|(at, _)| at)
        .chain([hay.len()])
        .filter_map(move |at| {
            let (before, from) = hay.split_at_checked(at)?;
            Some((before, from.strip_prefix(needle)?))
        })
}

fn mentions(hay: &str, needle: &str) -> bool {
    let (first, last) = (needle.chars().next(), needle.chars().next_back());
    places(hay, needle).any(|(before, after)| {
        let previous = before.chars().next_back();
        let next = after.chars().next();
        word(previous) != word(first.or(next)) && word(last.or(previous)) != word(next)
    })
}

fn names(head: &str, name: &str) -> bool {
    let starts = |before: &str| before.chars().next_back().is_none_or(text::space);
    places(head, name).any(|(before, after)| {
        (starts(before) || before.strip_suffix('@').is_some_and(starts))
            && after
                .trim_start_matches(text::space)
                .starts_with([',', ':'])
    })
}

fn label(role: &str) -> String {
    let mut chars = role.chars();
    let first: String = chars
        .next()
        .into_iter()
        .flat_map(char::to_uppercase)
        .collect();
    first + &chars.as_str().replace('-', " ")
}

fn rank<'a>(request: &str, candidates: &'a [Candidate]) -> Vec<Ranked<'a>> {
    let lowered = request.to_ascii_lowercase();
    let folded = canonical(request);
    let fits = |role: &str| {
        PATTERNS.iter().find(|(name, _)| *name == role).map_or_else(
            || mentions(&folded, &canonical(role)),
            |(_, pattern)| pattern.is_match(&lowered),
        )
    };
    let mut ranked: Vec<_> = candidates
        .iter()
        .map(|agent| Ranked {
            agent,
            role: agent
                .roles
                .iter()
                .map(String::as_str)
                .find(|role| fits(role))
                .or_else(|| {
                    agent.groups.iter().map(String::as_str).find(|group| {
                        let clean = canonical(group);
                        mentions(&folded, &clean)
                            || group
                                .split(|c: char| !c.is_alphanumeric())
                                .filter(|word| {
                                    word.len() >= 3
                                        && !["agent", "agents", "team", "group", "folder"]
                                            .contains(&word.to_ascii_lowercase().as_str())
                                })
                                .any(|word| mentions(&folded, &canonical(word)))
                    })
                })
                .filter(|role| !role.is_empty()),
            lead: agent
                .roles
                .iter()
                .any(|role| LEADS.contains(&role.as_str())),
        })
        .collect();
    ranked.sort_by_key(|r| {
        (
            Reverse(r.role.is_some()),
            r.agent.busy,
            r.agent.tier,
            Reverse(r.agent.near),
            r.agent.order,
        )
    });
    ranked
}

fn availability(agent: &Candidate) -> &'static str {
    if agent.busy {
        "busy, takes it next"
    } else {
        "free now"
    }
}

#[must_use]
pub fn choose(request: &str, candidates: &[Candidate]) -> Option<Choice> {
    let head = canonical(text::cut(request, 60));
    if let Some(named) = candidates
        .iter()
        .find(|c| names(&head, &canonical(&c.name)))
    {
        return Some(Choice {
            id: named.id.clone(),
            why: format!("You named {}", named.name),
            sure: Some(true),
        });
    }
    let ranked = rank(request, candidates);
    let wanted = ranked.first()?;
    let mut field: Vec<&Ranked> = ranked.iter().filter(|r| !r.agent.full).collect();
    if let Some((fit, role)) = field.iter().find_map(|r| Some((r, r.role?))) {
        let skipped = (wanted.agent.full && wanted.role.is_some())
            .then(|| format!("{} is at its limit", wanted.agent.name));
        let why: Vec<_> = skipped
            .into_iter()
            .chain([
                format!("{} work", label(role)),
                availability(fit.agent).to_owned(),
            ])
            .collect();
        return Some(Choice {
            id: fit.agent.id.clone(),
            why: why.join(" · "),
            sure: Some(true),
        });
    }
    if field.is_empty() {
        field = ranked.iter().collect();
    }
    let (best, reason) = match field.iter().find(|r| r.lead) {
        Some(lead) => (lead.agent, "The lead can plan it"),
        None => (
            field
                .iter()
                .map(|r| r.agent)
                .min_by_key(|a| (a.busy, Reverse(a.near), Reverse(a.tier), a.order))?,
            "Strongest available",
        ),
    };
    Some(Choice {
        id: best.id.clone(),
        why: format!("{reason} · {}", availability(best)),
        sure: Some(false),
    })
}

#[must_use]
pub fn parse_reply(reply: &str, count: usize) -> Option<Reply> {
    let from = reply.trim_start_matches(text::space);
    let digits = from.len() - from.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let (number, rest) = from.split_at_checked(digits)?;
    if !(1..=2).contains(&digits) || word(rest.chars().next()) {
        return None;
    }
    let index = number.parse::<usize>().ok()?.checked_sub(1)?;
    let rest = rest.trim_start_matches(text::space);
    let rest = rest.strip_prefix(['-', ':', '.', '·']).unwrap_or(rest);
    let rest = rest.trim_start_matches(text::space);
    let why = rest.split('\n').next().unwrap_or_default();
    (index < count).then(|| Reply {
        index,
        why: text::cut(text::trim(why), 120).to_owned(),
    })
}

#[must_use]
pub fn router_prompt(request: &str, candidates: &[Candidate]) -> String {
    let roster: Vec<_> = candidates
        .iter()
        .enumerate()
        .map(|(n, c)| {
            let roles = c.roles.join(", ");
            let roles = if roles.is_empty() { "no role" } else { &roles };
            let model = c
                .model
                .as_deref()
                .filter(|model| !model.is_empty())
                .unwrap_or(&c.provider);
            let busy = if c.busy { "busy" } else { "idle" };
            format!(
                "{}. {} · {roles} · {model} · tier {} · folder {} · {busy}",
                n + 1,
                c.name,
                c.tier,
                c.folder
            )
        })
        .collect();
    format!(
        "Pick the best agent for this task. Prefer an idle agent, the smallest tier that can do it well, and one already in the right folder. Reply with one line: the agent number, a space, then a reason under 12 words.\n\nAgents:\n{}\n\nTask:\n{}",
        roster.join("\n"),
        text::cut(request, 4000)
    )
}

#[must_use]
pub fn tier(pane: &Value) -> u8 {
    if let Some(set) = pane.get("tier").and_then(Value::as_f64) {
        for level in [1, 2, 3] {
            if (set - f64::from(level)).abs() < f64::EPSILON {
                return level;
            }
        }
    }
    let model = pane
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    if ["haiku", "mini", "nano", "flash", "lite", "small"]
        .iter()
        .any(|small| model.contains(small))
    {
        return 1;
    }
    let claude = pane.get("provider").and_then(Value::as_str) == Some("claude");
    if claude && (model.is_empty() || model == "default" || model.contains("opus")) {
        return 3;
    }
    2
}

#[must_use]
pub fn candidates(
    state: &Map<String, Value>,
    chatty: impl Fn(&Value) -> bool,
    busy: impl Fn(&str) -> bool,
    full: impl Fn(&Value) -> bool,
) -> Vec<Candidate> {
    let key = if truthy(state.get("focusProject")) {
        "cwd"
    } else {
        "brainRoot"
    };
    let here = state.get(key).and_then(Value::as_str);
    let panes = state.get("panes").and_then(Value::as_array);
    panes
        .into_iter()
        .flatten()
        .filter(|pane| chatty(pane))
        .enumerate()
        .map(|(order, pane)| {
            let field = |name: &str| pane.get(name).and_then(Value::as_str);
            let id = field("id").unwrap_or_default();
            let place = folder(state, pane).path;
            let base = place.trim_end_matches('/').rsplit('/').next();
            Candidate {
                id: id.to_owned(),
                name: field("name").unwrap_or_default().to_owned(),
                roles: pane
                    .get("roles")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|role| role.as_str().map(str::to_owned))
                    .collect(),
                groups: folders_of(state, id),
                provider: field("provider").unwrap_or_default().to_owned(),
                model: field("model").map(str::to_owned),
                tier: tier(pane),
                folder: base.unwrap_or_default().to_owned(),
                near: Some(place.as_str()) == here,
                busy: busy(id),
                full: full(pane),
                order,
            }
        })
        .collect()
}

pub fn pick(
    request: &str,
    candidates: &[Candidate],
    router: bool,
    claude_full: bool,
    ask: impl FnOnce(String, usize) -> Option<String>,
) -> io::Result<Choice> {
    let Some(quick) = choose(request, candidates) else {
        return Err(io::Error::other(
            "Add a Claude, Codex or Gemini agent first.",
        ));
    };
    if quick.sure == Some(true) || candidates.len() == 1 || !router || claude_full {
        return Ok(quick);
    }
    let mut field: Vec<_> = candidates.iter().filter(|c| !c.full).cloned().collect();
    if field.is_empty() {
        field = candidates.to_vec();
    }
    let answer = ask(router_prompt(request, &field), field.len())
        .and_then(|reply| parse_reply(&reply, field.len()));
    let Some(answer) = answer else {
        return Ok(quick);
    };
    Ok(field.get(answer.index).map_or_else(
        || quick.clone(),
        |agent| Choice {
            id: agent.id.clone(),
            why: if answer.why.is_empty() {
                quick.why.clone()
            } else {
                answer.why
            },
            sure: None,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::Outcome;

    fn agent(name: &str, roles: &[&str], order: usize) -> Candidate {
        Candidate {
            id: name.to_lowercase(),
            name: name.to_owned(),
            roles: roles.iter().map(|&role| role.to_owned()).collect(),
            tier: 2,
            order,
            ..Candidate::default()
        }
    }

    fn id(request: &str, field: &[Candidate]) -> String {
        choose(request, field).map_or_default(|choice| choice.id)
    }

    #[test]
    fn naming_an_agent_at_the_start_wins() {
        let field = [agent("Vega", &[], 0), agent("Lyra", &["engineer"], 1)];
        assert_eq!(id("Vega, fix the crash", &field), "vega");
        assert_eq!(id("@vega: look", &field), "vega");
        let late = "Fix the crash in the parser and ".repeat(3) + "Vega, thanks";
        assert_eq!(id(&late, &field), "lyra");
        assert_eq!(id("Vega is a fine name, fix the crash", &field), "lyra");
        assert_eq!(choose("anything", &[]), None);
    }

    #[test]
    fn roles_limits_leads_and_strength_decide_the_rest() {
        let mut full = agent("Full", &["engineer"], 0);
        full.full = true;
        let got = choose(
            "implement the feature",
            &[full, agent("Next", &["engineer"], 1)],
        );
        assert_eq!(
            got.map(|choice| choice.why).as_deref(),
            Some("Full is at its limit · Engineer work · free now")
        );
        let odd = [agent("A", &[], 0), agent("Odd", &["constructor"], 1)];
        assert_eq!(id("ask the constructor", &odd), "odd");
        let legal = [agent("A", &[], 0), agent("Pat", &["legal"], 1)];
        assert_eq!(id("Check the Legal wording", &legal), "pat");
        let led = [agent("A", &[], 0), agent("Boss", &["lead"], 1)];
        assert_eq!(id("hmm do something", &led), "boss");
        let mut near = agent("Near", &[], 2);
        (near.tier, near.near) = (3, true);
        let mut far = agent("Far", &[], 1);
        far.tier = 3;
        let got = choose("hmm do something", &[agent("Low", &[], 0), far, near]);
        assert_eq!(
            got.map(|choice| choice.why).as_deref(),
            Some("Strongest available · free now")
        );
        let mut busy_rev = agent("BusyRev", &[], 0);
        busy_rev.groups = vec!["Review Agents".to_owned()];
        busy_rev.busy = true;
        let mut idle_rev = agent("IdleRev", &[], 1);
        idle_rev.groups = vec!["Review Agents".to_owned()];
        let got = choose("pick a not in use review agent", &[busy_rev, idle_rev]);
        assert_eq!(got.map(|choice| choice.id).as_deref(), Some("idlerev"));
    }

    #[test]
    fn replies_are_read_and_bounded_and_the_router_is_used() -> Outcome {
        let reply = parse_reply("  1: idle and nearby\nextra line", 3).ok_or("reply")?;
        assert_eq!((reply.index, reply.why.as_str()), (0, "idle and nearby"));
        let long = format!("2 {}", "x".repeat(300));
        assert_eq!(parse_reply(&long, 3).map(|r| r.why.len()), Some(120));
        for bad in ["0 nothing", "4 too far", "Vega is best", "", "-1 no", "123"] {
            assert_eq!(parse_reply(bad, 3), None, "{bad}");
        }
        let field = [agent("A", &[], 0), agent("B", &[], 1)];
        let got = pick("hmm", &field, true, false, |prompt, _| {
            assert!(prompt.contains("2. B · no role ·  · tier 2 · folder  · idle"));
            Some("2 closer".to_owned())
        })?;
        assert_eq!(serde_json::to_string(&got)?, r#"{"id":"b","why":"closer"}"#);
        Ok(())
    }
}
