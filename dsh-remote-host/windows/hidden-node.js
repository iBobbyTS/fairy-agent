// Run under wscript.exe. Keep the task alive and relay Node's exit code to its watchdog.
var command = [];
for (var index = 0; index < WScript.Arguments.length; index++) {
  var argument = WScript.Arguments.Item(index);
  // Shell.Run expands percent-delimited environment variables even in quoted paths.
  if (/["%]/.test(argument)) WScript.Quit(2);
  command.push('"' + argument.replace(/\\+$/, "$&$&") + '"');
}
if (command.length < 2) WScript.Quit(2);
WScript.Quit(new ActiveXObject("WScript.Shell").Run(command.join(" "), 0, true));
