import type { ApprovalDecision, ApprovalPrompt } from "./types/mcp";

const ttl = { expirationTtl: 86400 };

export class ApprovalRequired extends Error {
  constructor(public readonly prompt: ApprovalPrompt) { super("Google approval required"); }
}

export class GoogleActionError extends Error {
  constructor(public readonly code: "approval_denied" | "approval_unavailable" |
    "google_policy_block" | "google_authorization_required" | "google_request_rejected" | "write_outcome_unknown") { super(code); }
}

// Each step has its own key so separate steps can complete within KV's per-key write interval.
export class Journal {
  constructor(
    private readonly kv: KVNamespace,
    private readonly key: string,
    readonly decision?: ApprovalDecision,
  ) {}

  at(step: string): Journal { return new Journal(this.kv, `${this.key}:${step}`, this.decision); }

  get<T>(step: string): Promise<T | null> { return this.kv.get<T>(`${this.key}:${step}`, "json"); }
  put(step: string, value: unknown): Promise<void> {
    return this.kv.put(`${this.key}:${step}`, JSON.stringify(value), ttl);
  }

  async memo<T>(step: string, work: () => Promise<T>): Promise<T> {
    const saved = await this.get<{ value: T }>(step);
    if (saved) return saved.value;
    const value = await work();
    await this.put(step, { value });
    return value;
  }
}
