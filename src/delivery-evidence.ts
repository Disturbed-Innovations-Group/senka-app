import type { DeliveryEvidence } from './state.ts';

export function deliveryEvidence(input: {
  readonly ahead: number | null;
  readonly target: string;
  readonly productionRef: string | null;
  readonly production: boolean | null;
  readonly live: boolean | null;
  readonly liveSource: string;
  readonly edge: boolean | null;
  readonly edgeSource: string;
}): DeliveryEvidence {
  return {
    development: {
      status: typeof input.ahead === 'number' ? input.ahead === 0 : null,
      source: `git rev-list --count ${input.target}..HEAD`,
    },
    productionBranch: {
      status: input.productionRef === null ? null : input.production,
      source: input.productionRef ?? 'no separate production branch was configured',
    },
    liveSite: { status: input.live, source: input.liveSource },
    edge: { status: input.edge, source: input.edgeSource },
  };
}
