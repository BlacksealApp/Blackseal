namespace Letters

structure Marks where
  read : Bool := false
  sending : Bool := false
  held : Bool := false

structure State where
  mem : Marks := {}
  disk : Marks := {}
  queued : Bool := true
  starting : Bool := false
  joined : Bool := false
  passed : Nat := 0
  taken : Nat := 0
  released : Nat := 0

inductive Step (marked : Bool) : State → State → Prop
  | save (s) : Step marked s { s with disk := s.mem }
  | start (s) : marked = true → s.queued = true →
      Step marked s { s with
        queued := false, starting := true,
        mem := { s.mem with sending := true }, disk := { s.mem with sending := true } }
  | startUnmarked (s) : marked = false → s.queued = true →
      Step marked s { s with queued := false, starting := true }
  | give (s) : s.starting = true →
      Step marked s { s with
        starting := false, joined := true,
        passed := s.passed + 1, mem := { read := true, sending := false, held := false } }
  | fail (s) : s.starting = true →
      Step marked s { s with
        starting := false, queued := true, mem := { s.mem with sending := false } }
  | giveUp (s) : s.starting = true →
      Step marked s { s with
        starting := false, mem := { s.mem with sending := false, held := true } }
  | take (s n) : s.passed = n + 1 → Step marked s { s with passed := n, taken := s.taken + 1 }
  | missed (s n stopped) : s.joined = true → s.passed = n + 1 →
      Step marked s { s with
        passed := n, joined := false, queued := !stopped,
        mem := { read := false, sending := false, held := stopped } }
  | crash (s) :
      Step marked s { s with
        starting := false, joined := false,
        queued := !s.disk.sending && !s.disk.read && !s.disk.held,
        mem := { read := s.disk.read, held := s.disk.held || s.disk.sending } }
  | release (s) : s.mem.held = true →
      Step marked s { s with
        queued := true, released := s.released + 1, mem := { s.mem with held := false } }

inductive Reach (marked : Bool) : State → Prop
  | start : Reach marked {}
  | next {s t} : Reach marked s → Step marked s t → Reach marked t

def requeues (m : Marks) : Prop := m.sending = false ∧ m.read = false ∧ m.held = false

structure Safe (s : State) : Prop where
  total : s.taken + s.passed ≤ s.released + 1
  queued : s.queued = true → s.taken + s.passed ≤ s.released
  starting : s.starting = true → s.taken + s.passed ≤ s.released
  mem : requeues s.mem → s.taken + s.passed ≤ s.released
  disk : requeues s.disk → s.taken + s.passed ≤ s.released
  marked : s.starting = true → s.mem.sending = true ∧ s.disk.sending = true
  free : s.queued = true ∨ s.starting = true ∨ s.joined = true → s.mem.held = false
  apart : s.joined = true → s.queued = false ∧ s.starting = false
  single : s.starting = true → s.queued = false

theorem safe {s} (h : Reach true s) : Safe s := by
  induction h with
  | start => constructor <;> simp
  | next _ step ih =>
    obtain ⟨a, b, c, d, e, f, g, i, j⟩ := ih
    cases step <;> constructor <;> simp_all [requeues] <;> grind

theorem once_per_release {s} (h : Reach true s) : s.taken ≤ s.released + 1 := by
  have := (safe h).total
  omega

theorem once {s} (h : Reach true s) (r : s.released = 0) : s.taken ≤ 1 := by
  have := once_per_release h
  omega

theorem unmarked_repeats : ∃ s, Reach false s ∧ s.released = 0 ∧ s.taken = 2 :=
  ⟨_, .next (.next (.next (.next (.next (.next (.next .start
    (.startUnmarked _ rfl rfl)) (.give _ rfl)) (.take _ 0 rfl)) (.crash _))
    (.startUnmarked _ rfl rfl)) (.give _ rfl)) (.take _ 0 rfl), rfl, rfl⟩

end Letters
