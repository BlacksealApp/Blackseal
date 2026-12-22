namespace Sends

structure State where
  opened : Bool := true
  calls : Nat := 0
  wire : Nat := 0
  ran : Nat := 0
  acked : Bool := false

inductive Step (resends : Bool) : State → State → Prop
  | call (s) : s.opened = true → s.calls = 0 →
      Step resends s { s with calls := 1, wire := s.wire + 1 }
  | read (s n) : s.wire = n + 1 → Step resends s { s with wire := n, ran := s.ran + 1 }
  | answer (s) : s.opened = true → 0 < s.ran → Step resends s { s with acked := true }
  | drop (s) : Step resends s { s with opened := false }
  | lose (s) : s.opened = false → Step resends s { s with wire := 0 }
  | reconnect (s) : Step resends s { s with opened := true }
  | again (s) : resends = true → s.opened = true → s.calls = 1 → s.acked = false →
      Step resends s { s with wire := s.wire + 1 }

inductive Reach (resends : Bool) : State → Prop
  | start : Reach resends {}
  | next {s t} : Reach resends s → Step resends s t → Reach resends t

theorem kept {s} (h : Reach false s) :
    s.ran + s.wire ≤ s.calls ∧ s.calls ≤ 1 ∧ (s.acked = true → 0 < s.ran) := by
  induction h with
  | start => simp
  | next _ step ih => cases step <;> simp_all <;> grind

theorem at_most_once {s} (h : Reach false s) : s.ran ≤ 1 := by
  have := kept h
  omega

theorem answered_ran_once {s} (h : Reach false s) (a : s.acked = true) : s.ran = 1 := by
  have ⟨x, y, z⟩ := kept h
  have := z a
  omega

theorem resending_repeats : ∃ s, Reach true s ∧ s.ran = 2 :=
  ⟨_, .next (.next (.next (.next .start (.call _ rfl rfl)) (.read _ 0 rfl))
    (.again _ rfl rfl rfl rfl)) (.read _ 0 rfl), rfl⟩

end Sends
