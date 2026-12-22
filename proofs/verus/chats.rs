use vstd::prelude::*;

verus! {

pub struct Session {
    pub serial: nat,
    pub record: int,
}

pub struct Written {
    pub serial: nat,
    pub agent: int,
    pub chat: int,
}

pub struct Desk {
    pub serial: nat,
    pub sessions: Map<int, Session>,
    pub written: Seq<Written>,
    pub origin: Map<nat, (int, int)>,
}

pub open spec fn start() -> Desk {
    Desk { serial: 0, sessions: Map::empty(), written: Seq::empty(), origin: Map::empty() }
}

pub open spec fn next(d: Desk) -> Desk {
    Desk { serial: d.serial + 1, ..d }
}

pub open spec fn open_session(d: Desk, agent: int, chat: int) -> Desk {
    let n = next(d);
    Desk {
        sessions: n.sessions.insert(agent, Session { serial: n.serial, record: chat }),
        origin: n.origin.insert(n.serial, (agent, chat)),
        ..n
    }
}

pub open spec fn shut_chat(d: Desk, agent: int) -> Desk {
    Desk { sessions: d.sessions.remove(agent), ..d }
}

pub open spec fn chat_exited(d: Desk, agent: int, serial: nat) -> Desk {
    if d.sessions.dom().contains(agent) && d.sessions[agent].serial == serial {
        shut_chat(d, agent)
    } else {
        d
    }
}

pub open spec fn heard(d: Desk, agent: int, serial: nat) -> Desk {
    if d.sessions.dom().contains(agent) && d.sessions[agent].serial == serial {
        Desk {
            written: d.written.push(Written { serial: serial, agent: agent, chat: d.sessions[agent].record }),
            ..d
        }
    } else {
        d
    }
}

pub enum Step {
    Next,
    Open { agent: int, chat: int },
    Shut { agent: int },
    Exited { agent: int, serial: nat },
    Heard { agent: int, serial: nat },
}

pub open spec fn step(d: Desk, s: Step) -> Desk {
    match s {
        Step::Next => next(d),
        Step::Open { agent, chat } => open_session(d, agent, chat),
        Step::Shut { agent } => shut_chat(d, agent),
        Step::Exited { agent, serial } => chat_exited(d, agent, serial),
        Step::Heard { agent, serial } => heard(d, agent, serial),
    }
}

pub open spec fn run(steps: Seq<Step>) -> Desk
    decreases steps.len(),
{
    if steps.len() == 0 { start() } else { step(run(steps.drop_last()), steps.last()) }
}

pub open spec fn belongs(d: Desk, w: Written) -> bool {
    d.origin.dom().contains(w.serial) && d.origin[w.serial] == (w.agent, w.chat)
}

pub open spec fn inv(d: Desk) -> bool {
    &&& forall|serial: nat| #[trigger] d.origin.dom().contains(serial) ==> serial <= d.serial
    &&& forall|agent: int| #[trigger] d.sessions.dom().contains(agent)
            ==> belongs(d, Written { serial: d.sessions[agent].serial, agent: agent, chat: d.sessions[agent].record })
    &&& forall|i: int| 0 <= i < d.written.len() ==> belongs(d, #[trigger] d.written[i])
}

pub proof fn step_keeps(d: Desk, s: Step)
    requires inv(d),
    ensures
        inv(step(d, s)),
        forall|serial: nat| #[trigger] d.origin.dom().contains(serial)
            ==> step(d, s).origin.dom().contains(serial) && step(d, s).origin[serial] == d.origin[serial],
{
    let n = step(d, s);
    assert forall|i: int| 0 <= i < n.written.len() implies belongs(n, #[trigger] n.written[i]) by {
        if i < d.written.len() {
            assert(belongs(d, d.written[i]));
        }
    }
    assert forall|agent: int| #[trigger] n.sessions.dom().contains(agent) implies belongs(
        n,
        Written { serial: n.sessions[agent].serial, agent: agent, chat: n.sessions[agent].record },
    ) by {
        if d.sessions.dom().contains(agent) {
            assert(belongs(d, Written { serial: d.sessions[agent].serial, agent: agent, chat: d.sessions[agent].record }));
        }
    }
}

pub proof fn i4_stream_writes_only_its_chat(steps: Seq<Step>)
    ensures
        inv(run(steps)),
        forall|i: int| 0 <= i < run(steps).written.len() ==> belongs(run(steps), #[trigger] run(steps).written[i]),
    decreases steps.len(),
{
    if steps.len() > 0 {
        i4_stream_writes_only_its_chat(steps.drop_last());
        step_keeps(run(steps.drop_last()), steps.last());
    }
}

}

fn main() {}
