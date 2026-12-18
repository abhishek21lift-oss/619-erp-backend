'use strict';
// Engine registry. Exactly one adapter serves a request, chosen from the
// snapshot the caller captured at entry — there is no cross-engine fallback.

const engineSettings = require('../engineSettings');
const openrouter = require('./openrouter');
const opencode = require('./opencode');

const ADAPTERS = Object.freeze({ openrouter, opencode });

function engineFor(name) {
  return Object.prototype.hasOwnProperty.call(ADAPTERS, name) ? ADAPTERS[name] : null;
}

function active(snapshot) {
  const snap = snapshot || engineSettings.snapshot();
  return { snapshot: snap, engine: engineFor(snap.active_engine) || openrouter };
}

function isConfigured(snapshot) {
  return active(snapshot).engine.isConfigured();
}

function configurationProblem(snapshot) {
  return active(snapshot).engine.configurationProblem();
}

function stop() {
  return opencode.stop();
}

module.exports = {
  ADAPTERS,
  engineFor,
  active,
  isConfigured,
  configurationProblem,
  stop,
};
