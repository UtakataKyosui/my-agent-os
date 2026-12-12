inductive Role where
  | requirements | implementation | review | design
  deriving DecidableEq, Repr

inductive Access where
  | read | write
  deriving DecidableEq, Repr

inductive Capability where
  | skill (id : String)
  | mcp (server tool resource : String) (access : Access)
  deriving DecidableEq, Repr

structure Job where
  id : String
  role : Role
  allowed : List Capability
  approved : List Capability
  valid : Bool
  connectionValid : Bool

-- allowed is the trusted job-specific allowlist, including concrete resources.
def roleAllows (r : Role) (c : Capability) : Prop :=
  match c with
  | .mcp server _ _ .write => r = .design ∧ server = "Pencil"
  | .mcp server _ _ .read =>
      server = "GitHub" ∨ server = "Notion" ∨ (r = .design ∧ server = "Pencil")
  | .skill id => id ∈ (match r with
    | .requirements => ["issue-triage", "repo-research", "acceptance-criteria"]
    | .implementation => ["implementation", "test-coverage", "repo-conventions"]
    | .review => ["diff-review", "test-coverage"]
    | .design => ["product-design", "interaction-design", "accessibility-review"])

def effective (j : Job) (c : Capability) : Prop :=
  j.valid = true ∧ j.connectionValid = true ∧ c ∈ j.approved ∧ c ∈ j.allowed ∧ roleAllows j.role c

theorem effective_within_approval (j : Job) (c : Capability)
    (h : effective j c) : c ∈ j.approved ∧ c ∈ j.allowed := ⟨h.2.2.1, h.2.2.2.1⟩

theorem no_invalid_grant (j : Job) (c : Capability) (h : j.valid = false) :
    ¬ effective j c := by simp [effective, h]

theorem no_grant_with_expired_connection (j : Job) (c : Capability)
    (h : j.connectionValid = false) : ¬ effective j c := by
  simp [effective, h]

def handoff (source : Job) (id : String) (role : Role) (allowed : List Capability) : Job :=
  { source with id := id, role := role, allowed := allowed, approved := [], valid := false, connectionValid := false }

theorem handoff_does_not_inherit (j : Job) (id : String) (r : Role)
    (a : List Capability) (c : Capability) :
    ¬ effective (handoff j id r a) c := by simp [effective, handoff]

theorem review_cannot_write (j : Job) (server tool resource : String)
    (hrole : j.role = .review) :
    ¬ effective j (.mcp server tool resource .write) := by
  simp [effective, roleAllows, hrole]

theorem independent_design_skill (j : Job) (h : j.role = .review) :
    ¬ effective j (.skill "product-design") := by
  simp [effective, roleAllows, h]

-- A permitted review can run. The denial theorems are not vacuous.
example : effective
    ⟨"review-1", .review, [.skill "diff-review"], [.skill "diff-review"], true, true⟩
    (.skill "diff-review") := by
  simp [effective, roleAllows]

theorem narrowed_permissions (before after : Job) (c : Capability)
    (r : after.role = before.role) (v : after.valid = true → before.valid = true)
    (cv : after.connectionValid = true → before.connectionValid = true)
    (a : after.approved ⊆ before.approved) (s : after.allowed ⊆ before.allowed)
    (h : effective after c) : effective before c :=
  ⟨v h.1, cv h.2.1, a h.2.2.1, s h.2.2.2.1, r ▸ h.2.2.2.2⟩
