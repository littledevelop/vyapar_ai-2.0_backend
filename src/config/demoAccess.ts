type DemoAccessEnvironment = {
  ENABLE_DEMO_LOGIN?: string;
  NODE_ENV?: string;
};

export const PUBLIC_DEMO_EMAIL = "public-demo@vyapar.ai";

export function isDemoLoginEnabled(
  environment: DemoAccessEnvironment = process.env,
): boolean {
  if (environment.ENABLE_DEMO_LOGIN === "true") return true;
  if (environment.ENABLE_DEMO_LOGIN === "false") return false;
  return environment.NODE_ENV !== "production";
}
