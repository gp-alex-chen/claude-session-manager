const stageLabels = {prepared: '待确认', dispatching: '发送中', submitted: '接收待核验', accepted: '已接收', unknown: '结果未知'};

export function deliveryStageLabel(stage, kind = 'feedback') {
  if (stage === 'canceled') return kind === 'file' ? '未发送' : '已取消';
  if (stage === 'queued' && kind === 'feedback') return '旧队列待发送';
  return stageLabels[stage] || stage;
}

export function createDeliveryRecord({el, item, kind = 'feedback'}) {
  const row = el('div', 'review-feedback-record');
  row.dataset[kind === 'file' ? 'taskId' : 'feedbackId'] = item.id;
  row.append(el('strong', '', deliveryStageLabel(item.stage, kind)), el('span', '', item.message || ''));
  if (kind === 'file') row.title = item.path;
  return row;
}
