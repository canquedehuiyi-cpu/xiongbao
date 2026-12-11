import {
  IconArrowDown,
  IconArrowUp,
  IconCirclePlus,
  IconSearch,
} from "@tabler/icons-react";
import {
  type ColumnDef,
  type ColumnFiltersState,
  columnFilteringFeature,
  createFilteredRowModel,
  createSortedRowModel,
  globalFilteringFeature,
  rowSortingFeature,
  type SortingState,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import type * as React from "react";
import { useMemo, useState } from "react";
import { PageEmpty } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { type AuditOutcome, outcomeOf } from "@/lib/audit/outcome";
import { cn } from "@/lib/utils";
import {
  type AuditEvent,
  botText,
  DecisionCell,
  OUTCOME_MARK,
  OUTCOME_ROW,
  searchTextOf,
  startedByText,
  WhatCell,
  WhenCell,
  WhoCell,
  whatText,
} from "./audit-cells";

/**
 * The audit log as a table: newest first, sortable by time, searchable across everything a row
 * shows. Sorting and search act on the events already loaded; the saved views above it are what
 * ask the server for a different set.
 */
const features = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
});

type NameFor = (botId: string) => string;

/** Only the hidden `search` column takes part in search; it holds every visible word of the row. */
const SEARCHABLE = new Set(["search"]);

/**
 * Columns that exist to be searched or filtered by and are not drawn as columns of their own. Who
 * started a row is drawn under its Bot (`WhoCell`), and still has a column for the Started by filter.
 */
const UNDRAWN = new Set(["search", "startedBy"]);

const INITIAL_SORT: SortingState = [{ id: "when", desc: true }];

const OUTCOME_LABEL: Record<AuditOutcome, string> = {
  allowed: "已放行",
  refused: "已拦截",
  "did-not-happen": "没有发生",
};

/**
 * The columns a toolbar button narrows by, each matching any of the values ticked. Like search, they
 * act on the rows already loaded.
 */
const FACETS = [
  { id: "mark", title: "状态" },
  { id: "bot", title: "员工" },
  { id: "startedBy", title: "发起方" },
] as const;

export function AuditTable({
  deploymentName = "本部署",
  events,
  footer,
  moreToLoad = false,
  nameFor,
  query,
  rowAction,
  storedNames = false,
  toolbar,
}: {
  /** What XiongBao itself is called in a row it started: 「本部署」 in Admin. */
  deploymentName?: string;
  events: AuditEvent[];
  /** Drawn under the last row, inside the scroll: where older events are asked for. */
  footer?: React.ReactNode;
  /** Whether the server has older events than `events`, so the count says these are the newest. */
  moreToLoad?: boolean;
  nameFor: NameFor;
  query: string;
  /** Whether a row's What shows the trail's stored name on hover: Admin's, not a person's. */
  storedNames?: boolean;
  /** Drawn under a row's Decision: Admin's "Why?" on the rows a control decided. */
  rowAction?: (event: AuditEvent) => React.ReactNode;
  /**
   * Drawn above the table, given how many rows it shows ("3 events", "1 of 3 events", "Newest 50
   * events" while older ones are still to load) and the filter buttons to place beside the search.
   * It stays put; only the rows under it scroll.
   */
  toolbar: (parts: {
    count: string;
    filters: React.ReactNode;
    /**
     * While the search box or a filter button is on: the rows the table draws, in its order, and
     * what narrowed them. `null` while neither is. The export writes these rows, so the file holds
     * what the table shows and nothing the search left out — also when the search happens to match
     * every loaded row, since older rows it would not match are still to load.
     */
    narrowed: AuditNarrowing | null;
  }) => React.ReactNode;
}) {
  const [sorting, setSorting] = useState<SortingState>(INITIAL_SORT);
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const columns = useMemo(
    () => auditColumns(nameFor, storedNames, deploymentName, rowAction),
    [nameFor, storedNames, deploymentName, rowAction],
  );
  const table = useTable({
    features,
    columns,
    data: events,
    getRowId: (event) => event.id,
    state: { sorting, globalFilter: query, columnFilters },
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    enableSortingRemoval: false,
    globalFilterFn: (row, _columnId, value: string) =>
      row
        .getValue<string>("search")
        .includes(String(value).trim().toLowerCase()),
    getColumnCanGlobalFilter: (column) => SEARCHABLE.has(column.id),
  });
  const rows = table.getRowModel().rows;

  return (
    <>
      {toolbar({
        count: countLabel(rows.length, events.length, moreToLoad),
        narrowed: narrowingOf(
          query,
          columnFilters,
          rows.map((row) => row.original),
        ),
        filters: FACETS.map((facet) => {
          const column = table.getColumn(facet.id);
          const selected = (column?.getFilterValue() as string[]) ?? [];
          return (
            <Facet
              key={facet.id}
              onChange={(next) =>
                column?.setFilterValue(next.length > 0 ? next : undefined)
              }
              options={tally(events, (event) =>
                String(column?.accessorFn?.(event, 0) ?? ""),
              )}
              selected={selected}
              title={facet.title}
            />
          );
        }),
      })}
      <Table
        containerClassName={rows.length > 0 ? "min-h-0 flex-1" : undefined}
      >
        <TableHeader className="sticky top-0 z-10 bg-card/95">
          {table.getHeaderGroups().map((group) => (
            <TableRow
              className="border-border/80 hover:bg-transparent"
              key={group.id}
            >
              {group.headers
                .filter((header) => !UNDRAWN.has(header.column.id))
                .map((header) => (
                  <TableHead
                    className={cn(
                      "h-9 text-[11.5px] font-medium tracking-[0.02em] text-muted-foreground",
                      header.column.id === "mark" && "w-8 pr-0 pl-4",
                    )}
                    key={header.id}
                  >
                    {header.isPlaceholder ? null : (
                      <table.FlexRender header={header} />
                    )}
                  </TableHead>
                ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const outcome = outcomeOf(row.original);
            return (
              <TableRow
                className={cn(
                  "border-border/60 transition-colors hover:bg-muted/35",
                  OUTCOME_ROW[outcome],
                )}
                data-outcome={outcome}
                key={row.id}
              >
                {row
                  .getAllCells()
                  .filter((cell) => !UNDRAWN.has(cell.column.id))
                  .map((cell) => (
                    <TableCell
                      className={cn(
                        cell.column.id === "mark" && "w-8 pr-0 pl-4",
                        cell.column.id === "when" &&
                          "whitespace-nowrap font-mono text-muted-foreground text-xs tabular-nums",
                        // Room for a Bot's name and "Started by a person" on a line each; a longer
                        // name wraps. Without it the column gave way to Decision's longer lines.
                        cell.column.id === "bot" && "min-w-40",
                        // Room for a reason line such as "Stopped by: Bots may not visit social
                        // media sites" on a line or two. Without it the column got what What, whose
                        // longest rows never wrap, left over: about 150px at 1280, and the rule's
                        // name ran to three lines.
                        cell.column.id === "decision" && "min-w-64",
                      )}
                      data-column={cell.column.id}
                      key={cell.id}
                    >
                      <table.FlexRender cell={cell} />
                    </TableCell>
                  ))}
              </TableRow>
            );
          })}
          {footer && rows.length > 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell
                className="p-0"
                colSpan={columns.length - UNDRAWN.size}
              >
                {footer}
              </TableCell>
            </TableRow>
          ) : null}
        </TableBody>
      </Table>
      {events.length > 0 && rows.length === 0 ? (
        <div className="px-4">
          <PageEmpty icon={IconSearch} title="没有匹配的事件">
            已加载的事件里，没有符合这次搜索和筛选的。
          </PageEmpty>
          {footer}
        </div>
      ) : null}
    </>
  );
}

/** A row passes when its value is one of those ticked. */
function anyOf(
  row: { getValue: <T>(id: string) => T },
  columnId: string,
  value: string[],
): boolean {
  return value.includes(row.getValue<string>(columnId));
}

/** Each value a column holds across the loaded events, with how many rows have it, most first. */
function tally(
  events: AuditEvent[],
  valueFor: (event: AuditEvent) => string,
): { value: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const event of events) {
    const value = valueFor(event);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/** A dashed button that opens a list of a column's values to tick, as in a data table's toolbar. */
function Facet({
  title,
  options,
  selected,
  onChange,
}: {
  title: string;
  options: { value: string; count: number }[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button className="border-dashed" size="sm" variant="outline" />
        }
      >
        <IconCirclePlus />
        {title}
        {selected.length > 0 ? (
          <span className="ml-1 rounded-sm bg-muted px-1 font-normal text-xs">
            {selected.length === 1 ? selected[0] : `已选 ${selected.length} 项`}
          </span>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="min-w-52">
        {options.map((option) => (
          <DropdownMenuCheckboxItem
            checked={selected.includes(option.value)}
            key={option.value}
            onCheckedChange={(next) =>
              onChange(
                next
                  ? [...selected, option.value]
                  : selected.filter((value) => value !== option.value),
              )
            }
          >
            <span className="truncate">{option.value}</span>
            <span className="ml-auto text-muted-foreground text-xs tabular-nums">
              {option.count}
            </span>
          </DropdownMenuCheckboxItem>
        ))}
        {selected.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onChange([])}>
              清除筛选
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * How many rows the table is showing, for the toolbar. While the server has older events than those
 * loaded, the count names them the newest, so it never reads as the size of the whole trail.
 */
/** The rows the search box and the filter buttons left in the table, and what they were. */
export type AuditNarrowing = {
  rows: AuditEvent[];
  /** The search box, trimmed; empty when only filter buttons narrow. */
  search: string;
  /** Each filter button that is on, by column, with the values ticked. */
  facets: Record<string, string[]>;
};

function narrowingOf(
  query: string,
  columnFilters: ColumnFiltersState,
  rows: AuditEvent[],
): AuditNarrowing | null {
  const search = query.trim();
  const facets = Object.fromEntries(
    columnFilters
      .filter(
        (filter) => Array.isArray(filter.value) && filter.value.length > 0,
      )
      .map((filter) => [filter.id, (filter.value as unknown[]).map(String)]),
  );
  if (!search && Object.keys(facets).length === 0) return null;
  return { rows, search, facets };
}

function countLabel(
  shown: number,
  loaded: number,
  moreToLoad: boolean,
): string {
  if (moreToLoad) {
    return shown === loaded
      ? `最新的 ${loaded} 条事件`
      : `最新的 ${loaded} 条事件中的 ${shown} 条`;
  }
  return shown === loaded
    ? `${loaded} 条事件`
    : `${loaded} 条事件中的 ${shown} 条`;
}

function auditColumns(
  nameFor: NameFor,
  storedNames: boolean,
  deployment: string,
  rowAction?: (event: AuditEvent) => React.ReactNode,
): ColumnDef<typeof features, AuditEvent>[] {
  return [
    {
      id: "mark",
      accessorFn: (event) => OUTCOME_LABEL[outcomeOf(event)],
      filterFn: anyOf,
      header: () => <span className="sr-only">状态</span>,
      cell: ({ row }) => (
        <span
          aria-hidden
          className={cn(
            "mt-1 block size-2.5 rounded-[3px]",
            OUTCOME_MARK[outcomeOf(row.original)],
          )}
        />
      ),
      enableSorting: false,
    },
    {
      id: "when",
      accessorFn: (event) => Date.parse(event.createdAt),
      header: ({ column }) => {
        const sorted = column.getIsSorted();
        return (
          <button
            className="-mx-1 inline-flex items-center gap-1 rounded px-1 hover:text-foreground"
            onClick={column.getToggleSortingHandler()}
            type="button"
          >
            时间
            {sorted === "asc" ? (
              <IconArrowUp className="size-3.5" />
            ) : (
              <IconArrowDown className="size-3.5" />
            )}
            <span className="sr-only">
              {sorted === "asc" ? "，最早的在前" : "，最新的在前"}
            </span>
          </button>
        );
      },
      cell: ({ row }) => <WhenCell event={row.original} />,
      sortFn: (a, b, id) => a.getValue<number>(id) - b.getValue<number>(id),
    },
    {
      id: "what",
      accessorFn: (event) => whatText(event),
      header: "动作",
      cell: ({ row }) => (
        <WhatCell event={row.original} storedName={storedNames} />
      ),
      enableSorting: false,
    },
    {
      id: "bot",
      accessorFn: (event) => botText(event, nameFor) || "无",
      filterFn: anyOf,
      header: "员工",
      cell: ({ row }) => (
        <WhoCell
          deployment={deployment}
          event={row.original}
          nameFor={nameFor}
        />
      ),
      enableSorting: false,
    },
    {
      id: "startedBy",
      accessorFn: (event) => startedByText(event, nameFor, deployment),
      filterFn: anyOf,
      header: () => null,
      cell: () => null,
      enableSorting: false,
    },
    {
      id: "decision",
      header: "结果",
      cell: ({ row }) => (
        <>
          <DecisionCell event={row.original} storedNames={storedNames} />
          {rowAction?.(row.original)}
        </>
      ),
      enableSorting: false,
    },
    {
      id: "search",
      accessorFn: (event) => searchTextOf(event, nameFor, deployment),
      header: () => null,
      cell: () => null,
      enableSorting: false,
    },
  ];
}
