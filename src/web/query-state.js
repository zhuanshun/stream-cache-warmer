export class Revision {
  constructor() { this.version = 0; }
  capture() { return this.version; }
  invalidate() { return ++this.version; }
  isCurrent(ticket) { return ticket === this.version; }
  apply(ticket, action) { if (!this.isCurrent(ticket)) return false; action(); return true; }
}

export class LatestRequest extends Revision {
  invalidate() { const value = super.invalidate(); if (this.active) this.queued = true; return value; }
  cancel() { super.invalidate(); this.queued = false; }
  run(load, applyResult) {
    this.load = load; this.applyResult = applyResult; this.queued = true;
    if (this.active) return this.active;
    this.active = (async () => {
      while (this.queued) {
        this.queued = false;
        const ticket = this.capture(), loader = this.load, apply = this.applyResult;
        let result;
        try { result = await loader(); }
        catch (error) { if (this.isCurrent(ticket)) throw error; continue; }
        if (this.isCurrent(ticket)) await apply(result);
      }
    })().finally(() => { this.active = null; });
    return this.active;
  }
}
