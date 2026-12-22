use vstd::prelude::*;

verus! {

pub struct Desk {
    pub views: Map<int, int>,
    pub mail: Map<int, int>,
    pub live: Map<int, int>,
}

pub struct Sent {
    pub views: Map<int, int>,
    pub mail: Map<int, int>,
    pub shown: Map<int, int>,
    pub live: Option<Map<int, int>>,
}

pub struct Window {
    pub views: Map<int, int>,
    pub mail: Map<int, int>,
    pub live: Map<int, int>,
}

pub struct World {
    pub desk: Desk,
    pub sent: Sent,
    pub window: Window,
}

pub open spec fn changed(cache: Map<int, int>, all: Map<int, int>) -> Map<int, int> {
    all.restrict(all.dom().filter(|key: int| !(cache.dom().contains(key) && cache[key] == all[key])))
}

pub open spec fn changed_views(cache: Map<int, int>, all: Map<int, int>) -> Map<int, int> {
    cache.union_prefer_right(changed(cache, all))
}

pub open spec fn dropped(cache: Map<int, int>, mail: Map<int, int>) -> Set<int> {
    cache.dom().difference(mail.dom())
}

pub open spec fn changed_mail(cache: Map<int, int>, mail: Map<int, int>) -> Map<int, int> {
    cache.union_prefer_right(changed(cache, mail)).remove_keys(dropped(cache, mail))
}

pub open spec fn take_state(window: Map<int, int>, patch: Map<int, int>) -> Map<int, int> {
    window.union_prefer_right(patch)
}

pub open spec fn take_mail(window: Map<int, int>, set: Map<int, int>, drop: Set<int>) -> Map<int, int> {
    window.remove_keys(drop).union_prefer_right(set)
}

pub open spec fn publish(w: World) -> World {
    let resend = w.sent.live != Some(w.desk.live);
    World {
        desk: w.desk,
        sent: Sent {
            views: changed_views(w.sent.views, w.desk.views),
            mail: changed_mail(w.sent.mail, w.desk.mail),
            shown: if resend { w.desk.live } else { w.sent.shown },
            live: Some(w.desk.live),
        },
        window: Window {
            views: take_state(w.window.views, changed(w.sent.views, w.desk.views)),
            mail: take_mail(w.window.mail, changed(w.sent.mail, w.desk.mail), dropped(w.sent.mail, w.desk.mail)),
            live: if resend { w.desk.live } else { w.window.live },
        },
    }
}

pub open spec fn pulse(w: World, id: int) -> World {
    if !w.desk.live.dom().contains(id) {
        w
    } else if w.sent.shown.dom().contains(id) && w.sent.shown[id] == w.desk.live[id] {
        w
    } else {
        let now = w.desk.live[id];
        World {
            desk: w.desk,
            sent: Sent { shown: w.sent.shown.insert(id, now), live: None, ..w.sent },
            window: Window { live: w.window.live.insert(id, now), ..w.window },
        }
    }
}

pub open spec fn snapshot(desk: Desk) -> Window {
    Window { views: desk.views, mail: desk.mail, live: desk.live }
}

pub open spec fn join(w: World) -> World {
    World { desk: w.desk, sent: w.sent, window: snapshot(w.desk) }
}

pub open spec fn prime(desk: Desk, shown: Map<int, int>) -> World {
    World {
        desk: desk,
        sent: Sent { views: desk.views, mail: desk.mail, shown: shown, live: Some(desk.live) },
        window: snapshot(desk),
    }
}

pub open spec fn current(w: World) -> bool {
    &&& w.sent.views == w.desk.views
    &&& w.sent.mail == w.desk.mail
    &&& w.sent.live == Some(w.desk.live)
    &&& forall|id: int| #[trigger] w.sent.shown.dom().contains(id) && w.desk.live.dom().contains(id)
            ==> w.sent.shown[id] == w.desk.live[id]
}

pub open spec fn inv(w: World) -> bool {
    &&& w.window.views == w.sent.views
    &&& w.window.mail == w.sent.mail
    &&& w.sent.views.dom() == w.desk.views.dom()
    &&& w.sent.live matches Some(live) ==> w.window.live == live
}

pub proof fn publish_reaches_snapshot(w: World)
    requires inv(w),
    ensures
        publish(w).window == snapshot(publish(w).desk),
        inv(publish(w)),
{
    let next = publish(w);
    assert(next.sent.views =~= w.desk.views);
    assert(next.window.views =~= w.desk.views);
    assert(next.sent.mail =~= w.desk.mail);
    assert(next.window.mail =~= w.desk.mail);
}

pub enum Step {
    Change { desk: Desk },
    Publish,
    Pulse { id: int },
    Join,
}

pub open spec fn step(w: World, s: Step) -> World {
    match s {
        Step::Change { desk } => World { desk: desk, ..w },
        Step::Publish => publish(w),
        Step::Pulse { id } => pulse(w, id),
        Step::Join => join(w),
    }
}

pub open spec fn allowed(w: World, s: Step) -> bool {
    match s {
        Step::Change { desk } => desk.views.dom() == w.desk.views.dom(),
        Step::Join => current(w),
        _ => true,
    }
}

pub open spec fn run(w: World, steps: Seq<Step>) -> World
    decreases steps.len(),
{
    if steps.len() == 0 { w } else { step(run(w, steps.drop_last()), steps.last()) }
}

pub open spec fn legal(w: World, steps: Seq<Step>) -> bool
    decreases steps.len(),
{
    steps.len() == 0 || (legal(w, steps.drop_last()) && allowed(run(w, steps.drop_last()), steps.last()))
}

pub proof fn step_keeps(w: World, s: Step)
    requires inv(w), allowed(w, s),
    ensures inv(step(w, s)),
{
    match s {
        Step::Publish => publish_reaches_snapshot(w),
        _ => {},
    }
}

pub proof fn run_keeps(w: World, steps: Seq<Step>)
    requires inv(w), legal(w, steps),
    ensures inv(run(w, steps)),
    decreases steps.len(),
{
    if steps.len() > 0 {
        run_keeps(w, steps.drop_last());
        step_keeps(run(w, steps.drop_last()), steps.last());
    }
}

pub proof fn i3_patches_equal_snapshot(desk: Desk, shown: Map<int, int>, steps: Seq<Step>)
    requires legal(prime(desk, shown), steps),
    ensures
        publish(run(prime(desk, shown), steps)).window
            == snapshot(run(prime(desk, shown), steps).desk),
{
    run_keeps(prime(desk, shown), steps);
    publish_reaches_snapshot(run(prime(desk, shown), steps));
}

pub proof fn join_during_unpublished_change_diverges()
    ensures exists|w: World, a: Desk, b: Desk|
        inv(w) && #[trigger] publish(step(join(step(w, Step::Change { desk: a })), Step::Change { desk: b })).window
            != snapshot(b),
{
    let old = Desk { views: map![0int => 1int], mail: Map::empty(), live: Map::empty() };
    let new = Desk { views: map![0int => 2int], mail: Map::empty(), live: Map::empty() };
    let w = prime(old, Map::empty());
    let end = publish(step(join(step(w, Step::Change { desk: new })), Step::Change { desk: old }));
    assert(changed(w.sent.views, old.views) =~= Map::<int, int>::empty());
    assert(end.window.views[0int] == 2int);
    assert(snapshot(old).views[0int] == 1int);
}

}

fn main() {}
