import { Card, DataStateNotice, DataTable, EmptyState, ErrorState, PageHeader, Skeleton } from '../components/ui';
import { useApi } from '../lib/api';
import type { UsageRow } from '../lib/api';
import { formatStatus } from '../lib/format';

export function UsageCosts() {
  const { result, error, loading, refetch } = useApi<(UsageRow & { id?: string })[]>('/usage');
  const rows = result?.data.map((row) => ({ ...row, id: `${row.provider}/${row.model}/${row.currency}` }));

  return (
    <>
      <PageHeader title="Usage & Costs" description="Usage recorded by this app. It is not a provider invoice; check the Anthropic Console for billing." />
      <DataStateNotice state={result?.meta.dataState} />

      <Card title="Recorded usage, this month">
        {loading ? (
          <Skeleton />
        ) : error ? (
          <ErrorState error={error} onRetry={refetch} />
        ) : rows?.length ? (
          <DataTable
            rows={rows}
            columns={[
              { header: 'Provider', cell: (r) => formatStatus(r.provider) },
              { header: 'Model', cell: (r) => r.model ?? '—' },
              { header: 'Events', cell: (r) => r.events },
              { header: 'Input tokens', cell: (r) => r.inputTokens },
              { header: 'Output tokens', cell: (r) => r.outputTokens },
              { header: 'Estimated cost', cell: (r) => (r.estimatedCost ? `${r.estimatedCost} ${r.currency}` : '—') },
            ]}
          />
        ) : result?.meta.dataState === 'database_not_configured' ? (
          <EmptyState title="Cannot load usage">Connect a database to see real records.</EmptyState>
        ) : (
          <EmptyState title="No usage recorded">Usage is logged once the AI and WhatsApp integrations are live.</EmptyState>
        )}
      </Card>
    </>
  );
}
