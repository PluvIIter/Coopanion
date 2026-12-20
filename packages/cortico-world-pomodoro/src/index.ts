/** Package entry: default export is the standalone `WorldDefinition`. */
import { pomodoroWorldDefinition } from './world.ts';

export default pomodoroWorldDefinition();

export {
  POMODORO_TOOL_DECLS,
  POMODORO_WORLD_ID,
  PomodoroWorld,
  defaultPomodoroConfig,
  pomodoroWorldDefinition,
  type PomodoroConfig,
  type PomodoroDailyStats,
  type PomodoroGuardrailsSink,
  type PomodoroPhase,
  type PomodoroStatusView,
  type PomodoroWorldAssembly,
} from './world.ts';
export { POMODORO_TEXT, type PomodoroText } from './webui/strings.ts';
