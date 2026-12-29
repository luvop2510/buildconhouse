import { View, useWindowDimensions } from 'react-native';
import type { TodayData } from '@/src/api/today';
import { HalfGauge, SegmentedMeter } from '@/src/design/graphics';
import { Surface, Txt, Skeleton } from '@/src/design/components';
import { useBp } from '@/src/design/responsive';
import { color, space } from '@/src/design/tokens';
import { quotationDisplayStatus } from '@/src/utils/quotationStatus';
import { kitchenStageColor, kitchenStageLabel } from '@/src/design/kitchenStageColors';

export function TodaySummary({ summary, unavailable = false }: { summary: TodayData['task_summary'] | undefined; unavailable?: boolean }) {
  const { isPhone } = useBp();
  const { fontScale } = useWindowDimensions();
  const stacked = fontScale > 1.3;
  const compact = isPhone || stacked;
  const share = summary && summary.open > 0 && summary.due_today <= summary.open ? summary.due_today / summary.open
    : summary?.open === 0 && summary.due_today === 0 ? 0 : null;
  const counts = [
    { label: 'Open tasks', value: summary?.open },
    { label: 'Overdue', value: summary?.overdue, urgent: true },
    { label: 'Due today', value: summary?.due_today },
    { label: 'Completed today', value: summary?.completed_today },
  ];

  return <Surface>
    <View testID="today-task-summary" style={{ flexDirection: stacked ? 'column' : 'row', alignItems: 'center', gap: space.x3 }}>
      <View style={{ flex: stacked ? undefined : 1, alignSelf: stacked ? 'stretch' : 'center', alignItems: compact ? 'stretch' : 'flex-end', flexDirection: compact ? 'column' : 'row', gap: space.x2 }}>
        {counts.map(({ label, value, urgent }) => (
          <View key={label} style={{ flex: compact ? undefined : 1, flexDirection: compact ? 'row' : 'column', alignItems: compact ? 'center' : 'flex-start', gap: space.x1 }}>
            <Txt v="caption" tone="soft" style={{ flex: compact ? 1 : undefined }}>{label}</Txt>
            {value != null ? <Txt v={compact ? 'money' : 'moneyLg'} tone={urgent && value > 0 ? 'risk' : 'ink'}>{value.toLocaleString('en-IN')}</Txt>
              : unavailable ? <Txt v="sub">—</Txt> : <Skeleton w={32} h={compact ? 20 : 28}/>}
          </View>
        ))}
      </View>
      <View style={{ alignItems: 'center', gap: space.x1 }}>
        <Txt v="caption" tone="soft">Due today / open</Txt>
        <HalfGauge size={104} testID="today-urgency-meter" ratio={share} label="Share of current open tasks due today" value={share == null ? 'Unavailable' : `${Math.round(share * 100)}%`}/>
      </View>
    </View>
  </Surface>;
}

export function WorkflowDistribution({workflow}:{workflow:TodayData['workflows'][number]}) {
 const tones=[color.action,color.inkMid,color.inkSoft];
 const kitchen=workflow.resource==='kitchen_projects';
 const quotation=workflow.resource==='quotations';
 const rows=workflow.statuses.map((row,i)=>{
  const status=quotation?quotationDisplayStatus(row.status):row.status;
  const label = kitchen ? kitchenStageLabel(row.status) : status === 'pending' && (quotation || workflow.resource === 'tiles') ? 'Pending' : status;
  return {...row,label,color:(kitchen?kitchenStageColor(row.status):undefined)??tones[i%tones.length]};
 });
 return <View testID={`today-workflow-${workflow.resource}`} style={{gap:space.x2}}>
  <View style={{flexDirection:'row',justifyContent:'space-between',gap:space.x2}}><Txt v="rowTitle" style={{flex:1}}>{workflow.label}</Txt><Txt v="num">{workflow.total.toLocaleString('en-IN')}</Txt></View>
  <SegmentedMeter testID={`today-workflow-meter-${workflow.resource}`} values={rows.map(row=>({value:row.count,color:row.color}))} label={`${workflow.label}. ${rows.map(row=>`${row.label}: ${row.count}`).join('. ')}`}/>
  {rows.map(row=><View key={row.status} testID={`today-workflow-stage-${workflow.resource}-${row.status}`} style={{flexDirection:'row',alignItems:'center',gap:space.x2}}><View testID={`today-workflow-swatch-${workflow.resource}-${row.status}`} aria-hidden style={{width:8,height:8,borderRadius:4,backgroundColor:row.color}}/><Txt v="sub" tone="soft" style={{flex:1}}>{row.label}</Txt><Txt v="num">{row.count.toLocaleString('en-IN')}</Txt></View>)}
 </View>;
}
