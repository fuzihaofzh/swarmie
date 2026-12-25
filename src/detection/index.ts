import { join } from 'node:path';
import { getConfigDir } from '../cli/config.js';
import { defaultAgentStateDetector } from './engine.js';
import { BUILTIN_AGENT_MANIFESTS } from './manifests/index.js';
import { DetectionRuleWatcher } from './overrides.js';

export { AgentStateDetector, defaultAgentStateDetector } from './engine.js';
export { BUILTIN_AGENT_MANIFESTS } from './manifests/index.js';
export { DetectionStabilizer } from './stabilizer.js';
export { chooseStateSignal } from './arbiter.js';
export { compileManifest } from './manifest.js';
export { selectDetectionRegion } from './regions.js';
export type {
  AgentDetectionResult,
  AgentLifecycleState,
  AgentStateManifest,
  AgentStateRule,
  AgentStateSource,
  DetectionExplanation,
  DetectionInput,
  DetectionMode,
  DetectionRegion,
  MatcherGroup,
  RuleEvaluation,
  StateSignal,
} from './types.js';

export { DetectionRuleWatcher } from './overrides.js';

/** Local rule files for the shared detector; inactive until started. */
export const detectionRules = new DetectionRuleWatcher(
  join(getConfigDir(), 'detection'), defaultAgentStateDetector, BUILTIN_AGENT_MANIFESTS,
);
