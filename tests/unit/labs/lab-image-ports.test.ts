import { describe, expect, it } from 'vitest';
import { effectiveWebPorts } from '../../../src/features/content/services/lab-image-ports';

describe('effectiveWebPorts', () => {
  it.each(['ansible', 'docker', 'cloud', 'k8s', 'Docker'])('offers no web port for terminal-only toolchain %s', (toolchain) => {
    expect(effectiveWebPorts(toolchain, [{ port: 3000, label: 'App' }])).toEqual([]);
  });

  it('keeps the real web UIs', () => {
    expect(effectiveWebPorts('jenkins', [{ port: 8080, label: 'Jenkins' }])).toEqual([{ port: 8080, label: 'Jenkins' }]);
    const monitoring = [
      { port: 9090, label: 'Prometheus' },
      { port: 3000, label: 'Grafana' },
    ];
    expect(effectiveWebPorts('monitoring', monitoring)).toEqual(monitoring);
  });

  it('keeps ports of unknown future toolchains and tolerates missing data', () => {
    expect(effectiveWebPorts('grafana', [{ port: 3000, label: 'Grafana' }])).toHaveLength(1);
    expect(effectiveWebPorts('base', null)).toEqual([]);
  });
});
