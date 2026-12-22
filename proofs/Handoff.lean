namespace Handoff

structure Saved where
  chats : Nat := 1
  working : Nat := 1
  brief : Bool := false
  letters : Nat := 0
  sending : Bool := false
  held : Bool := false

structure State where
  mem : Saved := {}
  disk : Saved := {}
  finished : Nat := 0

inductive Step : State → State → Prop
  | save (s) : Step s { s with disk := s.mem }
  | brief (s) : s.mem.working = 1 → Step s { s with mem := { s.mem with brief := true } }
  | dropped (s) : s.mem.working = 1 → Step s { s with mem := { s.mem with brief := false } }
  | finish (s) : s.mem.working = 1 → s.mem.brief = true →
      Step s { s with
        finished := s.finished + 1,
        mem := { s.mem with working := 0, brief := false, letters := s.mem.letters + 1 } }
  | start (s) : s.mem.letters = 1 → s.mem.held = false →
      Step s { s with mem := { s.mem with sending := true }, disk := { s.mem with sending := true } }
  | claim (s) : s.mem.letters = 1 → s.mem.sending = true →
      Step s { s with
        mem := { s.mem with
          letters := 0, sending := false, working := s.mem.working + 1, chats := s.mem.chats + 1 } }
  | fail (s stop) : s.mem.sending = true →
      Step s { s with mem := { s.mem with sending := false, held := stop } }
  | release (s) : s.mem.held = true → Step s { s with mem := { s.mem with held := false } }
  | crash (s) :
      Step s { s with
        mem := { s.disk with sending := false, held := s.disk.held || s.disk.sending } }

inductive Reach : State → Prop
  | start : Reach {}
  | next {s t} : Reach s → Step s t → Reach t

def Fine (finished : Nat) (s : Saved) : Prop :=
  s.working + s.letters = 1 ∧ s.chats + s.letters ≤ finished + 1

theorem fine {s} (h : Reach s) : Fine s.finished s.mem ∧ Fine s.finished s.disk := by
  induction h with
  | start => simp [Fine]
  | next _ step ih => cases step <;> simp_all [Fine] <;> omega

theorem one_owner {s} (h : Reach s) :
    (s.mem.working = 1 ∧ s.mem.letters = 0) ∨ (s.mem.working = 0 ∧ s.mem.letters = 1) := by
  have := (fine h).1.1
  omega

theorem one_successor {s} (h : Reach s) : s.mem.chats ≤ s.finished + 1 := by
  have := (fine h).1.2
  omega

end Handoff
