import { HyperAgent } from "./agent";
import {
  buildLoopGuidance,
  ControlLoop,
  fileFeedbackProvider,
} from "./control-loop";
import { TaskStatus } from "./types/agent/types";

export {
  TaskStatus,
  HyperAgent,
  ControlLoop,
  buildLoopGuidance,
  fileFeedbackProvider,
};
export default HyperAgent;

// For CommonJS compatibility
if (typeof module !== "undefined" && module.exports) {
  module.exports = HyperAgent;
  module.exports.HyperAgent = HyperAgent;
  module.exports.TaskStatus = TaskStatus;
  module.exports.ControlLoop = ControlLoop;
  module.exports.buildLoopGuidance = buildLoopGuidance;
  module.exports.fileFeedbackProvider = fileFeedbackProvider;
  module.exports.default = HyperAgent;
}
