namespace Wakes

def tries : Nat := 3
def deepest : Nat := 2

structure Letter where
  task : Bool
  attempt : Nat
  depth : Nat

def weight (l : Letter) : Nat :=
  (tries + 1 - l.attempt) + if l.task then tries + 1 else 0

def total : List Letter → Nat
  | [] => 0
  | l :: rest => weight l + total rest

structure State where
  waiting : List Letter := []
  running : List Letter := []
  acts : Nat := 0
  turns : Nat := 0

theorem total_append (a b : List Letter) : total (a ++ b) = total a + total b := by
  induction a with
  | nil => simp [total]
  | cons l rest ih => simp [total, ih]; omega

inductive Step (limit : Nat) : State → State → Prop
  | act (s task depth) : depth ≤ deepest →
      Step limit s { s with waiting := ⟨task, 0, depth⟩ :: s.waiting, acts := s.acts + 1 }
  | start (s a l b) : s.waiting = a ++ l :: b → s.running.length < limit →
      Step limit s { s with waiting := a ++ b, running := l :: s.running, turns := s.turns + 1 }
  | finish (s a l b) : s.running = a ++ l :: b → l.task = false →
      Step limit s { s with running := a ++ b }
  | answer (s a l b) : s.running = a ++ l :: b → l.task = true →
      Step limit s { s with
        running := a ++ b, waiting := ⟨false, 0, l.depth - 1⟩ :: s.waiting }
  | retry (s a l b) : s.running = a ++ l :: b → l.attempt < tries →
      Step limit s { s with
        running := a ++ b, waiting := { l with attempt := l.attempt + 1 } :: s.waiting }
  | giveUp (s a l b) : s.running = a ++ l :: b → Step limit s { s with running := a ++ b }

inductive Reach (limit : Nat) : State → Prop
  | start : Reach limit {}
  | next {s t} : Reach limit s → Step limit s t → Reach limit t

def spare (l : Letter) : Nat := weight l - 1

def left : List Letter → Nat
  | [] => 0
  | l :: rest => spare l + left rest

theorem left_append (a b : List Letter) : left (a ++ b) = left a + left b := by
  induction a with
  | nil => simp [left]
  | cons l rest ih => simp [left, ih]; omega

structure Safe (limit : Nat) (s : State) : Prop where
  budget : s.turns + total s.waiting + left s.running ≤ 8 * s.acts
  room : s.running.length ≤ limit
  waiting : ∀ l ∈ s.waiting, l.attempt ≤ tries ∧ l.depth ≤ deepest
  running : ∀ l ∈ s.running, l.attempt ≤ tries ∧ l.depth ≤ deepest

theorem safe {limit s} (h : Reach limit s) : Safe limit s := by
  induction h with
  | start => constructor <;> simp [total, left]
  | next _ step ih =>
    obtain ⟨budget, room, waiting, running⟩ := ih
    cases step with
    | act task depth d =>
      refine ⟨?_, room, ?_, running⟩
      · cases task <;> simp [total, weight, tries] <;> omega
      · intro l m
        simp at m
        rcases m with rfl | m
        · exact ⟨Nat.zero_le _, d⟩
        · exact waiting l m
    | start a l b e free =>
      have fine := waiting l (by simp [e])
      refine ⟨?_, by simp; omega, ?_, ?_⟩
      · simp only [e, total_append, total, left, spare] at budget ⊢
        have : 1 ≤ weight l := by simp only [weight]; omega
        omega
      · intro x m
        exact waiting x (by simp [e] at m ⊢; grind)
      · intro x m
        simp at m
        rcases m with rfl | m
        · exact fine
        · exact running x m
    | finish a l b e plain =>
      refine ⟨?_, ?_, waiting, fun x m => running x (by simp [e] at m ⊢; grind)⟩
      · simp only [e, left_append, left] at budget ⊢
        omega
      · simp [e] at room ⊢
        omega
    | answer a l b e task =>
      have fine := running l (by simp [e])
      refine ⟨?_, ?_, ?_, fun x m => running x (by simp [e] at m ⊢; grind)⟩
      · simp only [e, left_append, left, spare, weight, total, task, tries] at budget ⊢
        have := fine.1
        simp [tries] at this budget ⊢
        omega
      · simp [e] at room ⊢
        omega
      · intro x m
        simp at m
        rcases m with rfl | m
        · exact ⟨Nat.zero_le _, by have := fine.2; simp; omega⟩
        · exact waiting x m
    | retry a l b e more =>
      have fine := running l (by simp [e])
      refine ⟨?_, ?_, ?_, fun x m => running x (by simp [e] at m ⊢; grind)⟩
      · simp only [e, left_append, left, spare, weight, total] at budget ⊢
        simp only [tries] at *
        split at budget <;> simp_all <;> omega
      · simp [e] at room ⊢
        omega
      · intro x m
        simp at m
        rcases m with rfl | m
        · exact ⟨more, fine.2⟩
        · exact waiting x m
    | giveUp a l b e =>
      refine ⟨?_, ?_, waiting, fun x m => running x (by simp [e] at m ⊢; grind)⟩
      · simp only [e, left_append, left] at budget ⊢
        omega
      · simp [e] at room ⊢
        omega

theorem bounded {limit s} (h : Reach limit s) : s.turns ≤ 8 * s.acts := by
  have := (safe h).budget
  omega

theorem concurrent {limit s} (h : Reach limit s) : s.running.length ≤ limit := (safe h).room

theorem shallow {limit s} (h : Reach limit s) : ∀ l ∈ s.running, l.depth ≤ deepest :=
  fun l m => ((safe h).running l m).2

theorem nothing_without_work {limit s} (h : Reach limit s) (idle : s.acts = 0) : s.turns = 0 := by
  have := bounded h
  omega

end Wakes
