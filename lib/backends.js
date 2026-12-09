// Config handed to the engine for one entry of config.backends. A deep copy: engines write into it.
function mergeBackendConfig(config, entry) {
    const { backends, ...root } = config;
    const { name, capacity, ...fields } = entry;
    return structuredClone({ ...root, ...fields });
}

module.exports = { mergeBackendConfig };
