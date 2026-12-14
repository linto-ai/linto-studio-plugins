class LRU {
    constructor(max) {
        this.max = Math.max(1, max | 0);
        this.map = new Map();
    }

    get size() {
        return this.map.size;
    }

    has(key) {
        return this.map.has(key);
    }

    get(key) {
        const value = this.map.get(key);
        if (value === undefined) return undefined;
        this.map.delete(key);
        this.map.set(key, value);
        return value;
    }

    set(key, value) {
        if (this.map.has(key)) this.map.delete(key);
        else if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
        this.map.set(key, value);
    }

    clear() {
        this.map.clear();
    }
}

module.exports = LRU;
