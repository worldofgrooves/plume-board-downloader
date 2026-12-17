// What the manager is showing, and which job it belongs to.
//
// The manager used to keep `assets`, `selected` and `job` as separate globals
// that were updated at different times. A job started elsewhere replaced `job`
// while `assets` stayed put, so the page showed one board's name over another
// board's pins — and exporting sent the OLD board's media and metadata under the
// new heading. Binding assets and selection to one job id removes that class of
// bug: anything for a different job is rejected rather than merged.

export class AssetStore {
  constructor() { this.clear(); }

  clear() {
    this.jobId = null;
    this.assets = [];
    this.selected = new Set();   // asset.path
  }

  /**
   * Replace the contents with one job's FINAL asset list. A selection is never
   * carried from one job to another — paths from board A mean nothing for B.
   */
  load(jobId, assets) {
    const list = Array.isArray(assets) ? assets : [];
    const same = jobId === this.jobId;
    const live = new Set(list.map((a) => a.path));
    const hadEverything = same && this.assets.length > 0 && this.selected.size === this.assets.length;

    this.selected = same ? new Set([...this.selected].filter((p) => live.has(p))) : new Set();
    // First load, or the list grew while "everything" was selected: select all.
    if ((!this.selected.size && list.length) || hadEverything) this.selected = new Set(live);

    this.jobId = jobId;
    this.assets = list;
  }

  /** What a broadcast job update should do to the page. */
  onJobUpdate(job) {
    if (!job) return 'ignore';
    return job.id === this.jobId ? 'status' : 'reload';
  }

  chosen() {
    return this.assets.filter((a) => this.selected.has(a.path));
  }

  /** Exporting is only valid for the job currently on screen. */
  canExport(currentJobId) {
    return !!this.jobId && this.jobId === currentJobId && this.assets.length > 0;
  }
}
