// Agent Action Types
import {
  ActionType,
  ActionSchemaType,
  AgentActionDefinition,
  ActionContext,
  ActionOutput,
} from "./agent/actions/types";

// Agent Types
import {
  AgentOutputFn,
  AgentOutput,
  AgentStep,
  ActionCacheEntry,
  ActionCacheOutput,
  ActionCacheReplayResult,
  ActionCacheReplayStepResult,
  RunFromActionCacheParams,
  TaskParams,
  TaskOutput,
  Task,
  TaskStatus,
  TaskState,
  endTaskStatuses,
  PerformOptions,
} from "./agent/types";

// Config Types
import { MCPServerConfig, MCPConfig, HyperAgentConfig } from "./config";

// Control Loop Types
import {
  ActuatorFn,
  ActuatorResult,
  ControlDecision,
  ControlDecisionAction,
  ControllerFn,
  ControlLoopAgent,
  ControlLoopConfig,
  ControlLoopContext,
  ControlLoopFeedbackConfig,
  ControlLoopFlowControl,
  ControlLoopIterationKind,
  ControlLoopIterationRecord,
  ControlLoopResult,
  ControlLoopStatus,
  GateDecision,
  GateFn,
  SensorFn,
} from "./control-loop/types";

// Browser Provider Types
import BrowserProvider from "./browser-providers/types";

// Export all types
export {
  // Agent Action Types
  ActionType,
  ActionSchemaType,
  AgentActionDefinition,
  ActionContext,
  ActionOutput,

  // Agent Types
  AgentOutputFn,
  AgentOutput,
  AgentStep,
  ActionCacheEntry,
  ActionCacheOutput,
  ActionCacheReplayResult,
  ActionCacheReplayStepResult,
  RunFromActionCacheParams,
  TaskParams,
  TaskOutput,
  Task,
  TaskStatus,
  TaskState,
  PerformOptions,

  // Config Types
  MCPServerConfig,
  MCPConfig,
  HyperAgentConfig,

  // Control Loop Types
  ActuatorFn,
  ActuatorResult,
  ControlDecision,
  ControlDecisionAction,
  ControllerFn,
  ControlLoopAgent,
  ControlLoopConfig,
  ControlLoopContext,
  ControlLoopFeedbackConfig,
  ControlLoopFlowControl,
  ControlLoopIterationKind,
  ControlLoopIterationRecord,
  ControlLoopResult,
  ControlLoopStatus,
  GateDecision,
  GateFn,
  SensorFn,

  // Browser Provider Types
  BrowserProvider,
  endTaskStatuses,
};

// Extend NodeJS.ProcessEnv to include our environment variables
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace NodeJS {
    interface ProcessEnv {
      OPENAI_API_KEY?: string;
      GEMINI_API_KEY?: string;
    }
  }
}
