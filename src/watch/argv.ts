/** True when the first command word is `watch`: launchd runs it every 5 min, so no network update check. */
export function isWatchInvocation(argv: string[]): boolean {
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config")
      i++; // its value is not a command
    else if (!args[i].startsWith("-")) return args[i] === "watch";
  }
  return false;
}
