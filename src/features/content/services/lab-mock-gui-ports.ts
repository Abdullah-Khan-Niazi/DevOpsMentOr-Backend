/**
 * Ports of the simulated GUI consoles (GitHub, Nexus, the AWS console and DigitalOcean). The Labs engine answers them
 * itself for every instance, whatever the image, so a lab spec may name one as a step `servicePort` even though
 * the image does not list it. Keep in step with `MOCK_GUI_APPS` in Labs/src/mockgui/index.ts.
 */
export const MOCK_GUI_PORTS: ReadonlyArray<{ port: number; label: string }> = [
  { port: 9101, label: 'GitHub' },
  { port: 9102, label: 'Nexus' },
  { port: 9103, label: 'AWS console' },
  { port: 9104, label: 'DigitalOcean' },
];
