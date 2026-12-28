import type { PluginCapability } from "gloomberb/capabilities";
import type { AppConfig } from "gloomberb/types/config";
import { getGatewayConfig, isGatewayConfigured } from "gloom-ibkr/config";
import { DEPTH_CAPABILITY, DEPTH_OPERATION, parseDepthRequest, type DepthSnapshot } from "./depth";
import { ibkrGatewayManager } from "./service";

/**
 * Order book depth for the desktop view, which has no socket. The view names a
 * profile and a contract id; the connection comes from this process's config.
 */
export function createDepthCapability(getConfig: () => AppConfig): PluginCapability {
  return {
    id: DEPTH_CAPABILITY,
    name: "IBKR Market Depth",
    kind: "plugin-service",
    operations: {
      [DEPTH_OPERATION]: {
        kind: "stream",
        rendererSafe: true,
        cli: { summary: "Read-only order book for one IBKR contract", sideEffectLevel: "none" },
        subscribe(input: unknown, emit: (snapshot: DepthSnapshot) => void) {
          const { instanceId, conId } = parseDepthRequest(input);
          const instance = getConfig().brokerInstances.find((entry) => entry.id === instanceId);
          if (!instance || instance.brokerType !== "ibkr" || !isGatewayConfigured(instance.config)) {
            throw new Error("Choose a Gateway / TWS IBKR profile first.");
          }
          return ibkrGatewayManager.getService(instanceId).subscribeDepth(getGatewayConfig(instance.config), conId, emit);
        },
      },
    },
  };
}
