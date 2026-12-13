// When a download service may be used again. Saved with the queue, so a used-up
// daily limit is still known after a restart.

const HOUR = 3600_000;
// Automatic downloads only use what is left of the daily limit in its last hours,
// so that until then it is there for what the user asks for.
const LAST_HOURS = 2;

/** Thrown by a service's client: don't use it until `until` (ms). */
export class LimitError extends Error {
  /**
   * kind: "quota" (used up), "rate" (too fast), "auth" (key or login refused), "down" (not working).
   */
  constructor(provider, message, { kind, until }) {
    super(message);
    this.name = "LimitError";
    Object.assign(this, { provider, kind, until });
  }
}

export class Limits {
  constructor(queue) {
    this.queue = queue;
  }

  get(provider) {
    return (this.queue.data.limits[provider] ??= {});
  }

  set(provider, values) {
    Object.assign(this.get(provider), values);
    this.queue.changed();
  }

  block({ provider, message, kind, until }) {
    this.set(provider, { blockedUntil: until, reason: message, kind });
  }

  /** Why a service can't be used right now: { until, reason, kind } or null. */
  blocked(provider, now = Date.now()) {
    const { blockedUntil, reason, kind } = this.get(provider);
    return blockedUntil > now ? { until: blockedUntil, reason, kind } : null;
  }

  /** When automatic downloads may start: shortly before the daily limit starts over (midnight UTC, unless the service said otherwise). */
  opensAt(provider, now = Date.now()) {
    const { resetAt } = this.get(provider);
    const reset = resetAt > now ? resetAt : new Date(now).setUTCHours(24, 0, 0, 0);
    return reset - LAST_HOURS * HOUR;
  }

  /** At startup: with other keys or another login, what was used up no longer counts. */
  forgetIfChanged(provider, setup) {
    if (this.get(provider).setup === setup) return;
    this.set(provider, { setup, blockedUntil: 0, reason: null, kind: null, remaining: null, more: false, resetAt: null });
  }

  /** At startup: a refused key may have been corrected, and what was down may be up. */
  forgetTemporary() {
    for (const limit of Object.values(this.queue.data.limits)) {
      if (limit.kind !== "quota") Object.assign(limit, { blockedUntil: 0, reason: null, kind: null });
    }
  }
}
