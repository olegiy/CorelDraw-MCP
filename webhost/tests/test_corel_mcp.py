from conftest import implementation
from fixtures.session import ScriptedSession
from test_assets import png

from corel_agent.contracts import PreparedOperation, new_id


def operation(tool="corel_edit_text"):
    return PreparedOperation(operation_id=new_id(), run_id=new_id(), tool=tool,
                             arguments={"document_id": "fixture"}, document_id="fixture",
                             digest="0" * 64)


async def test_job_running_then_success():
    session = ScriptedSession()
    mcp = implementation("corel_mcp").CorelMcp(session=session, poll_interval=0.01)
    updates = []
    async def emit(update):
        updates.append(update)
    result = await mcp.call_job(operation(), emit)
    assert result.outcome == "succeeded" and result.applied is True
    assert [update.status for update in updates] == ["running", "succeeded"]
    assert session.calls[0][0] == "corel_edit_text"
    assert all(name == "corel_get_job" for name, _ in session.calls[1:])


async def test_observer_summary_passes_through_without_changing_outcome_or_replaying():
    session = ScriptedSession(('running', 'timed_out', 'succeeded'))
    summary = {'schema_version': 1, 'mode': 'observe', 'state': 'observing',
               'detected': 1, 'requires_operator': 1, 'action_attempted': 0,
               'dismissed': 0, 'events_truncated': False}
    session.base['vba_observer'] = summary
    mcp = implementation('corel_mcp').CorelMcp(session=session, poll_interval=0.01)
    updates = []

    async def emit(update):
        updates.append(update)

    result = await mcp.call_job(operation(), emit)
    assert result.outcome == 'succeeded'
    assert result.report['vba_observer'] == summary
    assert all(update.report['vba_observer'] == summary for update in updates)
    assert sum(name == 'corel_edit_text' for name, _ in session.calls) == 1


async def test_timed_out_then_success():
    session = ScriptedSession(("running", "timed_out", "succeeded"))
    mcp = implementation("corel_mcp").CorelMcp(session=session, poll_interval=0.01)
    updates = []
    async def emit(update):
        updates.append(update.status)
    result = await mcp.call_job(operation(), emit)
    assert result.outcome == "succeeded" and "timed_out" in updates
    assert sum(name == "corel_edit_text" for name, _ in session.calls) == 1


async def test_cleanup_failure_not_retried():
    session = ScriptedSession(("succeeded",), cleanup={"completed": False, "errors": [{"step": "fixture"}]})
    mcp = implementation("corel_mcp").CorelMcp(session=session, poll_interval=0.01)
    async def emit(update):
        pass
    result = await mcp.call_job(operation(), emit)
    assert result.outcome == "succeeded" and result.cleanup["completed"] is False
    assert result.isError is True and len(session.calls) == 1


async def test_transport_loss_before_job_id_uncertain():
    session = ScriptedSession(fail_dispatch=True)
    mcp = implementation("corel_mcp").CorelMcp(session=session)
    async def emit(update):
        raise AssertionError("No fabricated job binding")
    result = await mcp.call_job(operation(), emit)
    assert result.outcome == "unknown" and result.job_id is None and result.applied is None
    assert "canary" not in str(result.report)
    assert len(session.calls) == 1


def test_local_failure_without_job_is_not_applied():
    mcp = implementation("corel_mcp").CorelMcp(session=ScriptedSession())
    op = operation()
    failed = mcp._result(op, {"error": {"code": "SAFETY_BARRIER", "message": "blocked before dispatch"}})
    assert failed.outcome == "failed" and failed.job_id is None and failed.applied is False
    unknown_job = mcp._result(op, {"job_id": "known-job", "status": "failed",
                                   "error": {"message": "worker failed"}})
    assert unknown_job.applied is None


async def test_poll_timeout_is_monitoring_degraded():
    session = ScriptedSession(fail_poll=True)
    mcp = implementation("corel_mcp").CorelMcp(session=session, poll_interval=0.01)
    updates = []
    async def emit(update):
        updates.append(update)
    result = await mcp.call_job(operation(), emit)
    assert result.outcome == "succeeded"
    assert any(update.monitoring_state == "degraded" for update in updates)
    assert updates[-1].monitoring_state == "healthy"


async def test_preview_image_from_get_job():
    session = ScriptedSession(("succeeded",), tool="corel_preview", image=png())
    mcp = implementation("corel_mcp").CorelMcp(session=session)
    async def emit(update):
        pass
    result = await mcp.call_job(operation("corel_preview"), emit)
    assert result.images[0].mime_type == "image/png"
    assert session.calls[-1][0] == "corel_get_job" and session.calls[-1][1]["include_preview"]


async def test_cdr_image_requires_explicit_bitmap_request():
    async def emit(update):
        pass

    for selected in (False, True):
        session = ScriptedSession(tool='corel_analyze_cdr', image=png())
        mcp = implementation("corel_mcp").CorelMcp(session=session)
        args = {'path': r'C:\Пример.cdr', 'source_sha256': 'a' * 64}
        if selected:
            args['bitmap_ref'] = 'td:5'
        op = operation('corel_analyze_cdr').model_copy(update={'arguments': args, 'document_id': None})
        result = await mcp.call_job(op, emit)
        assert result.outcome == 'succeeded' and bool(result.images) == selected
        assert session.calls[-1][1]['include_preview'] == selected
