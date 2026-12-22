import { trustedIpc } from "./trusted-ipc.js";
import {
  layoutChannels,
  type WorkspaceLayoutsSnapshot,
  type WorkspaceViewStateSetRequest,
} from "../shared/layout-ipc.js";
import {
  getLayoutsSnapshot,
  setDrawerHeightSnapshot,
  setPageWidthSnapshot,
  setPaneLayoutSnapshot,
  setRailWidthSnapshot,
  setWorkspaceViewStateSnapshot,
} from "./layout-store.js";

export function registerLayoutIpc(): void {
  trustedIpc.handle(layoutChannels.get, (): Promise<WorkspaceLayoutsSnapshot> => getLayoutsSnapshot());
  trustedIpc.handle(
    layoutChannels.setWorkspaceViewState,
    (_event, request: WorkspaceViewStateSetRequest): Promise<WorkspaceLayoutsSnapshot> =>
      setWorkspaceViewStateSnapshot(request),
  );
  trustedIpc.handle(layoutChannels.setPaneLayout, (_event, value: unknown) => setPaneLayoutSnapshot(value));
  trustedIpc.handle(layoutChannels.setRailWidth, (_event, width: unknown): Promise<void> => setRailWidthSnapshot(width));
  trustedIpc.handle(layoutChannels.setPageWidth, (_event, width: unknown): Promise<void> => setPageWidthSnapshot(width));
  trustedIpc.handle(layoutChannels.setDrawerHeight, (_event, height: unknown): Promise<void> => setDrawerHeightSnapshot(height));
}
