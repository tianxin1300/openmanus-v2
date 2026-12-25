import { evaluatePolicy } from "../policy/index.mjs";

export function actor(user) {
  return {
    tenantId: user.userId, userId: user.userId, actorId: user.actorId,
    actorType: user.actorType, authnMethod: user.authnMethod,
    capabilitySet: [
      "chat:send", "task:create", "task:read", "task:approve", "task:cancel",
      "task:advance", "audit:append", "workflow:schedule", "provider:invoke",
      "github:read", "github:branch:create", "github:file:write", "github:checks:read",
      "github:pr:create", "github:pr:merge", "workspace:exec",
    ],
  };
}

export function authorize(user, capability, resource) {
  return evaluatePolicy({ principal: { ...actor(user), resourceScope: resource }, capability, resource });
}
