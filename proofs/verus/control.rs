use vstd::prelude::*;

verus! {

pub struct Access {
    pub grant: nat,
    pub agent: Option<int>,
    pub until: int,
}

pub struct Use {
    pub agent: int,
    pub job: Option<nat>,
    pub grant: Option<nat>,
}

pub struct Desk {
    pub serial: nat,
    pub now: int,
    pub access: Option<Access>,
    pub jobs: Map<int, nat>,
    pub waiting: Seq<Use>,
    pub asked: Set<Use>,
    pub sharing: Set<Use>,
    pub revoked: Set<nat>,
    pub honoured: Seq<nat>,
}

pub open spec fn start() -> Desk {
    Desk {
        serial: 0,
        now: 0,
        access: None,
        jobs: Map::empty(),
        waiting: Seq::empty(),
        asked: Set::empty(),
        sharing: Set::empty(),
        revoked: Set::empty(),
        honoured: Seq::empty(),
    }
}

pub open spec fn revoke(d: Desk) -> Desk {
    match d.access {
        Some(access) => Desk { access: None, revoked: d.revoked.insert(access.grant), ..d },
        None => d,
    }
}

pub open spec fn grant(d: Desk, agent: Option<int>) -> Desk {
    let r = revoke(d);
    Desk {
        serial: r.serial + 1,
        access: Some(Access { grant: r.serial + 1, agent: agent, until: r.now + 600000 }),
        ..r
    }
}

pub open spec fn release_control(d: Desk, agent: int) -> Desk {
    if d.access matches Some(access) && access.agent == Some(agent) { revoke(d) } else { d }
}

pub open spec fn permits(d: Desk, agent: int) -> bool {
    d.access matches Some(access) && d.now < access.until
        && (access.agent == None::<int> || access.agent == Some(agent))
}

pub open spec fn allowed(d: Desk, asked: Use) -> bool {
    &&& asked.grant is Some
    &&& d.access matches Some(access) && Some(access.grant) == asked.grant
    &&& permits(d, asked.agent)
    &&& asked.job is None || (d.jobs.dom().contains(asked.agent) && Some(d.jobs[asked.agent]) == asked.job)
}

pub open spec fn honour(d: Desk, asked: Use) -> Desk {
    Desk { honoured: d.honoured.push(asked.grant->0), ..d }
}

pub open spec fn use_control(d: Desk, agent: int, job: Option<nat>) -> Desk {
    let held = match d.access {
        Some(access) => Some(access.grant),
        None => None,
    };
    Desk { waiting: d.waiting.push(Use { agent: agent, job: job, grant: held }), ..d }
}

pub open spec fn perform(d: Desk) -> Desk {
    if d.waiting.len() == 0 {
        d
    } else {
        let asked = d.waiting.first();
        let n = Desk { waiting: d.waiting.drop_first(), ..d };
        if allowed(n, asked) {
            honour(Desk { asked: n.asked.insert(asked), ..n }, asked)
        } else {
            n
        }
    }
}

pub open spec fn answered(d: Desk, asked: Use, reads: bool) -> Desk {
    if !d.asked.contains(asked) {
        d
    } else {
        let n = Desk { asked: d.asked.remove(asked), ..d };
        if !allowed(n, asked) {
            n
        } else if reads {
            Desk { sharing: n.sharing.insert(asked), ..n }
        } else {
            honour(n, asked)
        }
    }
}

pub open spec fn share(d: Desk, asked: Use, agreed: bool) -> Desk {
    if !d.sharing.contains(asked) {
        d
    } else {
        let n = Desk { sharing: d.sharing.remove(asked), ..d };
        if agreed && allowed(n, asked) { honour(n, asked) } else { n }
    }
}

pub enum Step {
    Next,
    Tick { by: nat },
    Job { agent: int, number: nat },
    Revoke,
    Grant { holder: Option<int> },
    Release { agent: int },
    UseControl { agent: int, job: Option<nat> },
    Perform,
    Answered { asked: Use, reads: bool },
    Share { asked: Use, agreed: bool },
}

pub open spec fn step(d: Desk, s: Step) -> Desk {
    match s {
        Step::Next => Desk { serial: d.serial + 1, ..d },
        Step::Tick { by } => Desk { now: d.now + by, ..d },
        Step::Job { agent, number } => Desk { jobs: d.jobs.insert(agent, number), ..d },
        Step::Revoke => revoke(d),
        Step::Grant { holder } => grant(d, holder),
        Step::Release { agent } => release_control(d, agent),
        Step::UseControl { agent, job } => use_control(d, agent, job),
        Step::Perform => perform(d),
        Step::Answered { asked, reads } => answered(d, asked, reads),
        Step::Share { asked, agreed } => share(d, asked, agreed),
    }
}

pub open spec fn run(d: Desk, steps: Seq<Step>) -> Desk
    decreases steps.len(),
{
    if steps.len() == 0 { d } else { step(run(d, steps.drop_last()), steps.last()) }
}

pub open spec fn inv(d: Desk) -> bool {
    &&& forall|g: nat| #[trigger] d.revoked.contains(g) ==> g <= d.serial
    &&& d.access matches Some(access) ==> access.grant <= d.serial && !d.revoked.contains(access.grant)
}

pub proof fn step_keeps(d: Desk, s: Step, g: nat)
    requires inv(d),
    ensures
        inv(step(d, s)),
        d.revoked.contains(g) ==> step(d, s).revoked.contains(g),
        d.revoked.contains(g) ==> step(d, s).honoured.len() >= d.honoured.len(),
        d.revoked.contains(g) ==> forall|i: int| d.honoured.len() <= i < step(d, s).honoured.len()
            ==> #[trigger] step(d, s).honoured[i] != g,
{
}

pub proof fn i9_revoked_stays_revoked(d: Desk, steps: Seq<Step>, g: nat)
    requires inv(d), d.revoked.contains(g),
    ensures
        inv(run(d, steps)),
        run(d, steps).revoked.contains(g),
        run(d, steps).access matches Some(access) ==> access.grant != g,
        run(d, steps).honoured.len() >= d.honoured.len(),
        forall|i: int| d.honoured.len() <= i < run(d, steps).honoured.len()
            ==> #[trigger] run(d, steps).honoured[i] != g,
    decreases steps.len(),
{
    if steps.len() > 0 {
        i9_revoked_stays_revoked(d, steps.drop_last(), g);
        let before = run(d, steps.drop_last());
        step_keeps(before, steps.last(), g);
        let after = run(d, steps);
        assert forall|i: int| d.honoured.len() <= i < after.honoured.len() implies #[trigger] after.honoured[i] != g by {
            if i < before.honoured.len() {
                assert(after.honoured[i] == before.honoured[i]);
            }
        }
    }
}

pub proof fn every_reachable_state_holds(steps: Seq<Step>)
    ensures inv(run(start(), steps)),
    decreases steps.len(),
{
    if steps.len() > 0 {
        every_reachable_state_holds(steps.drop_last());
        step_keeps(run(start(), steps.drop_last()), steps.last(), 0);
    }
}

}

fn main() {}
