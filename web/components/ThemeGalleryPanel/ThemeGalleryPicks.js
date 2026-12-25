const COMPARE_LIMIT = 3;

/**
 * The entries picked for comparison, in pick order. The panel decides what each outcome shows.
 */
export class ThemeGalleryPicks {
  #ids = [];

  /** @returns {string[]} */
  get ids() {
    return this.#ids;
  }

  /**
   * @param {string} id
   * @returns {boolean}
   */
  has(id) {
    return this.#ids.includes(id);
  }

  /**
   * @param {string} id
   * @returns {'added' | 'removed' | 'full'}
   */
  toggle(id) {
    if (this.has(id)) {
      this.#ids = this.#ids.filter((item) => item !== id);
      return 'removed';
    }
    if (this.#ids.length >= COMPARE_LIMIT) return 'full';
    this.#ids = [...this.#ids, id];
    return 'added';
  }

  clear() {
    this.#ids = [];
  }
}
