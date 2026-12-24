"""Single-turn diagnostic execution through the normal Pipeline scheduler."""

from __future__ import annotations

import asyncio
import time
import uuid

from langbot_plugin.api.entities.builtin.platform import entities, events, message
from langbot_plugin.api.entities.builtin.provider.session import LauncherTypes

from ..authz import Permission, require_permission
from ..context import ExecutionContext, RequestContext
from ....utils import constants
from ....workspace.errors import WorkspaceNotFoundError


def normalize_run_session_id(value: object) -> str | None:
    """Validate an optional caller-provided session key for one pipeline run.

    The WebSocket reply router only resolves canonical UUID v4 session ids
    (see websocket_manager.is_valid_session_id), so callers must pass one.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError('session_id must be a string')
    session_id = value.strip()
    if not session_id:
        return None
    try:
        parsed = uuid.UUID(session_id)
    except (ValueError, AttributeError, TypeError):
        raise ValueError('session_id must be a canonical UUID v4') from None
    if parsed.version != 4 or str(parsed) != session_id:
        raise ValueError('session_id must be a canonical UUID v4')
    return session_id


def assistant_replies_after(messages: list[dict], baseline_id: int) -> list[dict]:
    """Return assistant messages appended after the baseline message id."""
    replies: list[dict] = []
    for message in messages or []:
        if not isinstance(message, dict) or message.get('role') != 'assistant':
            continue
        message_id = message.get('id')
        if isinstance(message_id, bool) or not isinstance(message_id, int):
            continue
        if message_id > baseline_id:
            replies.append(message)
    return replies


async def run_pipeline(
    ap,
    context: RequestContext,
    pipeline_uuid: str,
    text: str,
    *,
    timeout: float = 60,
    session_id: str | None = None,
) -> dict:
    """Run in a caller-provided or fresh session.

    A stable ``session_id`` keeps the same conversation identity across calls,
    so the runner can read prior transcript history. A timed-out request is
    never submitted again.
    """
    require_permission(context, Permission.RUNTIME_OPERATE)
    if not isinstance(text, str) or not text.strip() or len(text) > 100_000:
        raise ValueError('message must contain 1..100000 characters')
    if await ap.pipeline_service.get_pipeline(context, pipeline_uuid) is None:
        raise WorkspaceNotFoundError('Pipeline not found')
    session_id = normalize_run_session_id(session_id) or str(uuid.uuid4())

    bot = await ap.platform_mgr.get_websocket_proxy_bot(context)
    adapter = bot.adapter
    baseline_id = max(
        (
            message['id']
            for message in adapter.get_websocket_messages(pipeline_uuid, 'person', session_id)
            if isinstance(message, dict)
            and isinstance(message.get('id'), int)
            and not isinstance(message.get('id'), bool)
        ),
        default=0,
    )
    launcher_id = f'websocket_{pipeline_uuid}:{session_id}'
    chain = message.MessageChain([message.Plain(text=text)])
    event = events.FriendMessage(
        sender=entities.Friend(id=launcher_id, nickname='CLI', remark='CLI'),
        message_chain=chain,
        time=time.time(),
    )
    execution = ExecutionContext.from_request(
        context, bot_uuid=constants.WEBSOCKET_PROXY_BOT_UUID, pipeline_uuid=pipeline_uuid
    )
    query = await ap.query_pool.add_query(
        bot_uuid=constants.WEBSOCKET_PROXY_BOT_UUID,
        launcher_type=LauncherTypes.PERSON,
        launcher_id=launcher_id,
        sender_id=launcher_id,
        message_event=event,
        message_chain=chain,
        adapter=adapter,
        pipeline_uuid=pipeline_uuid,
        variables={'_cli_run_status': 'failed'},
        execution_context=execution,
    )
    completed = asyncio.Event()
    # add_query returns without yielding after enqueueing, so the scheduler
    # cannot remove this query before its completion notification is attached.
    object.__setattr__(query, '_completion_event', completed)
    data = {'pipeline_uuid': pipeline_uuid, 'session_id': f'person_{launcher_id}', 'query_id': query.query_uuid}
    try:
        await asyncio.wait_for(completed.wait(), timeout=timeout)
    except asyncio.TimeoutError:
        return {**data, 'status': 'unknown', 'error': 'Execution status unknown; do not automatically retry.'}

    replies = assistant_replies_after(
        adapter.get_websocket_messages(pipeline_uuid, 'person', session_id),
        baseline_id,
    )
    data.update(
        status=query.variables['_cli_run_status'],
        replies=replies,
        reply='\n'.join(reply.get('content', '') for reply in replies),
        message_id=query.variables.get('_monitoring_message_id'),
    )
    if data['status'] != 'completed':
        data['error'] = query.variables.get(
            '_cli_run_error', 'Pipeline failed or was dropped; inspect the message and call records.'
        )
    return data
