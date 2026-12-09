// The only file that reaches into @khala/agent; esbuild bundles it into the extension.
export {
  wakeLine, driverAllowed, readWakeState, cancelAttempt, failAttempt, stateRoot, readWorkspaceBinding,
  COMPANION_DRIVER, COMPANION_FILE, WAKE_REQUEST_FILE,
  type CompanionReport, type WakeRequest,
} from '@khala/agent/wake-shared';
