/**
 * Tracks 1-to-N session-to-tab ownership:
 * - Each session owns a Set of tabs (`ownedTabs`) plus one current default tab (`activeTab`).
 * - Opening additional tabs with `new-tab` keeps previous tabs owned by the same session
 *   so other concurrent agents cannot claim them as unbound tabs.
 * - Closing the active tab promotes the most recently added remaining owned tab.
 */
export class SessionStore {
  constructor() {
    /** @type {Map<string, { activeTab: string | null, ownedTabs: Set<string> }>} */
    this._map = new Map();
  }

  _ensure(sessionName) {
    let entry = this._map.get(sessionName);
    if (!entry) {
      entry = { activeTab: null, ownedTabs: new Set() };
      this._map.set(sessionName, entry);
    }
    return entry;
  }

  bind(sessionName, tabId) {
    if (!sessionName || !tabId) return;
    const entry = this._ensure(sessionName);
    entry.ownedTabs.add(tabId);
    entry.activeTab = tabId;
  }

  claimOnly(sessionName, tabId) {
    if (!sessionName || !tabId) return;
    const entry = this._ensure(sessionName);
    entry.ownedTabs.add(tabId);
    if (!entry.activeTab) {
      entry.activeTab = tabId;
    }
  }

  pruneSession(sessionName, isAliveFn) {
    const entry = this._map.get(sessionName);
    if (!entry) return null;

    if (typeof isAliveFn === 'function') {
      for (const id of [...entry.ownedTabs]) {
        if (!isAliveFn(id)) {
          entry.ownedTabs.delete(id);
        }
      }
      if (entry.activeTab && !isAliveFn(entry.activeTab)) {
        entry.activeTab = null;
      }
    }

    if (entry.activeTab && !entry.ownedTabs.has(entry.activeTab)) {
      entry.activeTab = null;
    }

    if (entry.ownedTabs.size === 0) {
      this._map.delete(sessionName);
      return null;
    }

    if (!entry.activeTab) {
      const remaining = [...entry.ownedTabs];
      entry.activeTab = remaining[remaining.length - 1] || null;
    }

    return entry;
  }

  getActiveTab(sessionName, isAliveFn) {
    const entry = this.pruneSession(sessionName, isAliveFn);
    return entry ? entry.activeTab : null;
  }

  getOwnedTabs(sessionName, isAliveFn) {
    const entry = this.pruneSession(sessionName, isAliveFn);
    return entry ? [...entry.ownedTabs] : [];
  }

  onTabClosed(tabId) {
    for (const [sess, entry] of this._map.entries()) {
      const hadTab = entry.ownedTabs.delete(tabId);
      if (!hadTab && entry.activeTab !== tabId) continue;

      if (entry.ownedTabs.size === 0) {
        this._map.delete(sess);
        continue;
      }

      if (entry.activeTab === tabId || !entry.activeTab) {
        const remaining = [...entry.ownedTabs];
        entry.activeTab = remaining[remaining.length - 1] || null;
      }
    }
  }

  ownersOfTab(tabId) {
    const owners = [];
    for (const [sess, entry] of this._map.entries()) {
      if (entry.ownedTabs.has(tabId)) {
        owners.push(sess);
      }
    }
    return owners;
  }

  isTabOwned(tabId) {
    for (const entry of this._map.values()) {
      if (entry.ownedTabs.has(tabId)) {
        return true;
      }
    }
    return false;
  }

  get size() {
    let count = 0;
    for (const entry of this._map.values()) {
      if (entry.ownedTabs.size > 0) count += 1;
    }
    return count;
  }
}
