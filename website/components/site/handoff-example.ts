export const loginFix = {
  project: "atlas-web",
  decision: "Session tokens expire after 15 minutes.",
  file: "src/auth/refresh.ts",
  test: "npm test -- auth",
};
