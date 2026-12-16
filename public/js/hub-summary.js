// Describe what the event records. A later task status never turns a request into a completion.
const short = (value, limit) => {
  const chars = Array.from(
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
};
export function brief(m, name, lang) {
  const vi = lang === 'vi';
  const pick = (a, b) => (vi ? a : b);
  const who = (id) => short(name(id) || id, 32);
  const system = pick('Hệ thống', 'System');
  const sender =
    m.senderType === 'agent'
      ? who(m.senderId)
      : m.senderType === 'owner'
        ? pick('Chủ sở hữu', 'Owner')
        : m.senderType === 'operator'
          ? pick('Người vận hành', 'Operator')
          : system;
  const recipients = Array.isArray(m.recipientIds)
    ? m.recipientIds.filter((id) => typeof id === 'string' && id)
    : [];
  const to =
    recipients.slice(0, 2).map(who).join(', ') +
    (recipients.length > 2 ? ' +' + (recipients.length - 2) : '');
  const subject = short(m.taskTitle || m.workflowTitle, 70);
  const job = subject
    ? '“' + subject + '”'
    : m.taskId
      ? pick('việc ', 'task ') + String(m.taskId).slice(0, 8)
      : pick('công việc', 'the task');
  const suffix = to ? pick(' cho ', ' to ') + to : '';
  if (m.reviewRecipient && m.eventAgentId)
    return pick(
      who(m.eventAgentId) + ' đề nghị ' + who(m.reviewRecipient) + ' duyệt ' + job + '.',
      who(m.eventAgentId) + ' asked ' + who(m.reviewRecipient) + ' to review ' + job + '.',
    );
  const event =
    m.eventType === 'result' && m.outcome === 'done' ? 'task.completed' : String(m.eventType).toLowerCase();
  switch (event) {
    case 'review_request':
    case 'review.requested':
      return to
        ? pick(
            sender + ' đề nghị ' + to + ' duyệt ' + job + '.',
            sender + ' asked ' + to + ' to review ' + job + '.',
          )
        : pick(sender + ' đề nghị duyệt ' + job + '.', sender + ' requested a review of ' + job + '.');
    case 'review_result':
    case 'review.submitted':
      return pick(
        sender + ' đã gửi kết quả duyệt ' + job + suffix + '.',
        sender + ' sent the review of ' + job + suffix + '.',
      );
    case 'task.completed': {
      const agent = m.eventAgentId ? who(m.eventAgentId) : '';
      if (m.outcome === 'done')
        return agent
          ? pick(agent + ' vừa hoàn thành ' + job + '.', agent + ' completed ' + job + '.')
          : pick('Đã hoàn thành ' + job + '.', 'Completed ' + job + '.');
      if (m.outcome === 'failed')
        return pick('Không hoàn thành được ' + job + '.', 'Failed to complete ' + job + '.');
      if (m.outcome === 'cancelled') return pick('Đã hủy ' + job + '.', 'Cancelled ' + job + '.');
      return pick('Đã ghi nhận kết quả ' + job + '.', 'A result was recorded for ' + job + '.');
    }
    case 'task':
      return to
        ? pick(
            sender + ' đã giao ' + job + ' cho ' + to + '.',
            sender + ' assigned ' + job + ' to ' + to + '.',
          )
        : pick('Đã cập nhật ' + job + '.', 'Updated ' + job + '.');
    case 'task.claimed':
      return to
        ? pick(to + ' đã nhận ' + job + '.', to + ' picked up ' + job + '.')
        : pick('Đã có người nhận ' + job + '.', 'Someone picked up ' + job + '.');
    case 'handover':
      return pick(
        sender + ' đã gửi thông tin bàn giao ' + job + suffix + '.',
        sender + ' sent handover notes for ' + job + suffix + '.',
      );
    case 'progress':
      return pick(
        sender + ' đã cập nhật tiến độ ' + job + suffix + '.',
        sender + ' shared progress on ' + job + (to ? ' with ' + to : '') + '.',
      );
    case 'blocker':
      return pick(
        sender + ' báo vướng mắc khi làm ' + job + '.',
        sender + ' reported a blocker on ' + job + '.',
      );
    case 'decision_required':
      return pick(sender + ' cần quyết định về ' + job + '.', sender + ' needs a decision on ' + job + '.');
    case 'question':
      return pick(sender + ' có câu hỏi về ' + job + '.', sender + ' asked about ' + job + '.');
    case 'request':
      return pick(
        sender + ' gửi yêu cầu về ' + job + suffix + '.',
        sender + ' sent a request about ' + job + suffix + '.',
      );
    case 'result':
      return pick('Đã có kết quả cho ' + job + '.', 'A result is available for ' + job + '.');
    case 'error':
      return pick('Đã ghi nhận lỗi khi xử lý ' + job + '.', 'An error was recorded for ' + job + '.');
    case 'permission':
      return pick(sender + ' đang chờ cấp quyền.', sender + ' is waiting for permission.');
    case 'quota.hold':
      return pick('Tạm dừng do hạn mức.', 'Work is on hold due to quota.');
    case 'quota.recovered':
      return pick('Hạn mức đã khả dụng trở lại.', 'Quota is available again.');
  }
  if (m.senderType === 'agent' && !m.taskId && !subject)
    return pick(sender + ' đã gửi tin nhắn' + suffix + '.', sender + ' sent a message' + suffix + '.');
  if (m.senderType === 'agent')
    return pick(
      sender + ' gửi thông tin về ' + job + suffix + '.',
      sender + ' shared an update on ' + job + (to ? ' with ' + to : '') + '.',
    );
  return pick(
    'Hệ thống đã cập nhật ' + (subject || m.taskId ? job : 'trạng thái') + '.',
    'The system updated ' + (subject || m.taskId ? job : 'the status') + '.',
  );
}

// The Dashboard and the 3D scene receive Office events, not Hub projections.
export function officeBrief(event, snapshot, lang) {
  const task = snapshot.tasks?.find((t) => t.id === event.taskId);
  const review =
    event.kind === 'task' && event.data?.reviewTaskId && event.data.reviewTaskId === task?.reviewTaskId
      ? snapshot.tasks?.find((t) => t.id === task.reviewTaskId && t.projectId === task.projectId)
      : null;
  const complete =
    event.kind === 'result' &&
    task?.status === 'done' &&
    task.agentId === event.agentId &&
    (!event.data?.taskId || event.data.taskId === event.taskId) &&
    task.startedAt != null &&
    event.ts >= task.startedAt &&
    event.ts <= task.finishedAt;
  const from = event.kind === 'task' && event.data?.fromAgentId;
  const candidate = event.data?.hub;
  const authored =
    event.kind === 'system' &&
    candidate &&
    candidate.senderId === event.agentId &&
    ['owner', 'agent', 'operator'].includes(candidate.senderType) &&
    typeof candidate.key === 'string' &&
    candidate.key.startsWith(candidate.senderType + ':' + candidate.senderId + ':')
      ? candidate
      : null;
  return brief(
    {
      eventType: authored?.eventType || (event.kind === 'tool' ? 'PROGRESS' : event.kind),
      senderId: from || event.agentId,
      senderType:
        authored?.senderType ||
        (from === 'owner'
          ? 'owner'
          : from || (event.agentId && event.kind !== 'task' && event.kind !== 'system')
            ? 'agent'
            : 'system'),
      recipientIds: authored?.recipientIds || (from ? [event.agentId] : []),
      outcome: complete ? 'done' : null,
      eventAgentId: complete || review ? event.agentId : null,
      reviewRecipient: review?.agentId,
      taskTitle: task?.title,
      taskId: event.taskId,
    },
    (id) => snapshot.agents?.find((a) => a.id === id)?.name || id,
    lang,
  );
}
