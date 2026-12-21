// Start with the terminal's environment. Drop settings for any previous
// Board, checkout or verification command before applying the new identity.
export function childEnv(row, project, parent = process.env) {
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) =>
    !key.startsWith("BOARD_") && !key.startsWith("VB_") && !["HUDDLE_VERIFY", "OLDPWD", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(key)));
  if (parent.VB_BIN) env.VB_BIN = parent.VB_BIN;
  return { ...env, PWD: row.cwd, BOARD_PROFILE: row.profile, BOARD_URL: project.url };
}
