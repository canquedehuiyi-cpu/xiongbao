/**
 * What a person's computer is called where they are told which one something is about: 「办公室」, and
 * with the end of its number when another of theirs has the same name, as the Devices page tells them
 * apart: 「办公室」（尾号 4f9a21）. Undefined for a machine that is not on the list.
 */
export function computerCalled(
  deviceId: string,
  list: readonly { deviceId: string; name: string }[],
): string | undefined {
  const device = list.find((each) => each.deviceId === deviceId);
  if (!device) return undefined;
  const namesake = list.some(
    (other) => other !== device && other.name === device.name,
  );
  return namesake
    ? `「${device.name}」（尾号 ${deviceId.slice(-6)}）`
    : `「${device.name}」`;
}
