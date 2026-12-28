/**
 * The Bun entry: the terminal, and the desktop's Bun process.
 *
 * This is the only place that names the socket implementation. The service
 * module every pane imports never does, so the browser entry can share it
 * without dragging `@stoqey/ib` into a bundle that cannot open a socket.
 */
import type { GloomPlugin } from "gloomberb/types/plugin";
import { createDepthCapability } from "./gateway/depth-capability";
import { setNativeIbkrGatewayModuleLoader } from "./gateway/service";
import { ibkrGatewayPlugin as sharedPlugin } from "./plugin";

setNativeIbkrGatewayModuleLoader(() => import("./gateway/service/native"));

export const ibkrGatewayPlugin: GloomPlugin = {
  ...sharedPlugin,
  setup(ctx) {
    ctx.registerCapability(createDepthCapability(() => ctx.getConfig()));
    return sharedPlugin.setup?.(ctx);
  },
};
export default ibkrGatewayPlugin;
