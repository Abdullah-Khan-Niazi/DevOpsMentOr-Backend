/**
 * Ports a lab image really serves a web UI on.
 *
 * `io.devopsmentor.ports` image labels list *potential* ports. Some toolchain images
 * label a port nothing listens on by default (ansible 3000, docker 8080, cloud 80,
 * k8s 80), which made the lab editor offer a "Web UI" that was a dead end. Those
 * toolchains are terminal-only: no web port is exposed or offered for them. Images with
 * a real UI (jenkins 8080, monitoring 3000/9090/9093) and unknown future toolchains keep
 * the ports their labels declare.
 *
 * This filters at read/sync time, so it needs no image rebuild. The Dockerfile labels of
 * these four images were corrected too; a rebuild only makes the labels agree.
 */
export const TERMINAL_ONLY_TOOLCHAINS: ReadonlySet<string> = new Set(['ansible', 'docker', 'cloud', 'k8s']);

export interface WebPort {
  port: number;
  label: string;
}

export function effectiveWebPorts<T extends WebPort>(toolchain: string, ports: ReadonlyArray<T> | null | undefined): T[] {
  if (TERMINAL_ONLY_TOOLCHAINS.has(toolchain.toLowerCase())) {
    return [];
  }
  return [...(ports ?? [])];
}
