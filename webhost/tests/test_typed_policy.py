import hashlib
import json
import shutil
import subprocess

import pytest
from conftest import ROOT
from jsonschema import Draft202012Validator

from corel_agent.contracts import AgentError, OperationContext, ToolDefinition, new_id
from corel_agent.policy import Policy


@pytest.fixture(scope='session')
def typed_catalog():
    result = subprocess.run([shutil.which('node'), str(ROOT / 'webhost/tests/fixtures/catalog.mjs')],
                            capture_output=True, text=True, encoding='utf-8', check=True)
    return tuple(ToolDefinition.model_validate(tool) for tool in json.loads(result.stdout))


@pytest.fixture
def typed_policy(typed_catalog):
    return Policy(typed_catalog)


@pytest.fixture
def binding():
    return OperationContext(run_id=new_id(), document_id='fixture-b')


def test_typed_catalog_excludes_code_and_strips_host_fields_from_every_union_branch(typed_policy, binding):
    tools = {tool.name: tool for tool in typed_policy.catalog(binding)}
    assert {'corel_create_batch', 'corel_update_batch', 'corel_create_shapes', 'corel_edit_curve', 'corel_find_text', 'corel_preflight',
            'corel_import', 'corel_manage_pages', 'corel_layout_shapes', 'corel_describe_api',
            'corel_measure_shapes', 'corel_set_transparency', 'corel_apply_drop_shadow'} <= tools.keys()
    assert not {'corel_execute_vba', 'corel_build_vba', 'corel_prune_artifacts'} & tools.keys()
    for name, tool in tools.items():
        def check(schema):
            assert not {'request_id', 'document_id', 'deadline_seconds', 'sha256', 'size_bytes'} & schema.get('properties', {}).keys(), name
            for keyword in ('oneOf', 'anyOf', 'allOf'):
                for branch in schema.get(keyword, []):
                    check(branch)
        check(tool.input_schema)
    schema = tools['corel_transform_shapes'].input_schema
    assert not list(Draft202012Validator(schema).iter_errors({
        'action': 'move', 'page_index': 2, 'static_ids': [1001], 'dx_mm': 5, 'dy_mm': 7}))
    transparency = tools['corel_set_transparency'].input_schema
    assert not list(Draft202012Validator(transparency).iter_errors({
        'page_index': 1, 'static_ids': [1001], 'kind': 'uniform', 'value': 40,
        'applied_to': 'fill', 'merge_mode': 'normal'}))
    for invalid in [{'kind': 'gradient'}, {'kind': 'uniform', 'applied_to': 'both', 'merge_mode': 'normal'},
                    {'kind': 'uniform', 'value': 101, 'applied_to': 'fill', 'merge_mode': 'normal'},
                    {'kind': 'uniform', 'value': 40, 'applied_to': 'fill', 'merge_mode': 'xor'}]:
        assert list(Draft202012Validator(transparency).iter_errors(
            {**invalid, 'page_index': 1, 'static_ids': [1001]})), invalid
    # kind none needs no envelope fields; the per-kind presence rules live in the zod refines and the worker,
    # not in the generated JSON Schema (conditional requirements are checked by schema.parse, not jsonschema).
    assert not list(Draft202012Validator(transparency).iter_errors({
        'page_index': 1, 'static_ids': [1001], 'kind': 'none'}))
    assert not list(Draft202012Validator(transparency).iter_errors({
        'page_index': 1, 'static_ids': [1001], 'kind': 'none', 'merge_mode': 'behind'}))
    drop_shadow = tools['corel_apply_drop_shadow'].input_schema
    valid_shadow = {'page_index': 1, 'static_ids': [1001], 'kind': 'shadow', 'type': 'bottom', 'opacity': 80,
                    'feather': 15, 'offset_x_mm': 3, 'offset_y_mm': -4,
                    'color': {'model': 'rgb', 'r': 0, 'g': 0, 'b': 0},
                    'feather_type': 'outside', 'feather_edge': 'linear', 'merge_mode': 'multiply', 'fade': 30}
    assert not list(Draft202012Validator(drop_shadow).iter_errors(valid_shadow))
    assert not list(Draft202012Validator(drop_shadow).iter_errors(
        {'page_index': 1, 'static_ids': [1001], 'kind': 'none'}))
    assert not list(Draft202012Validator(drop_shadow).iter_errors(
        {'page_index': 1, 'static_ids': [1001], 'kind': 'none', 'merge_mode': 'behind'}))
    for overrides in [{'kind': 'remove'}, {'type': 'middle'}, {'feather_type': 'gauss'},
                      {'feather_edge': 'inverse-squared'}, {'merge_mode': 'xor'}, {'opacity': 101},
                      {'feather': -1}, {'offset_x_mm': 1000.5}, {'fade': 101},
                      {'color': {'model': 'rgb', 'r': 256, 'g': 0, 'b': 0}}]:
        assert list(Draft202012Validator(drop_shadow).iter_errors({**valid_shadow, **overrides})), overrides


async def test_transparency_is_a_mutation_with_postchecks_and_host_binding(typed_policy, binding):
    args = {'page_index': 1, 'static_ids': [1001], 'kind': 'fountain', 'start': 0, 'end': 100, 'type': 'radial',
            'center_offset_x_percent': 20, 'applied_to': 'outline', 'merge_mode': 'multiply', 'freeze': True}
    operation = await typed_policy.prepare('corel_set_transparency', args, binding)
    assert operation.arguments['document_id'] == binding.document_id and operation.corel_request_id
    assert 'value' not in operation.arguments
    assert operation.required_postchecks == ('corel_inspect_document',)
    assert 'corel_preview' not in operation.required_postchecks
    assert (await typed_policy.classify(operation, binding)).decision == 'allow'
    changed = binding.model_copy(update={'document_id': 'fixture-a'})
    assert (await typed_policy.classify(operation, changed)).decision == 'deny'
    assert args == {'page_index': 1, 'static_ids': [1001], 'kind': 'fountain', 'start': 0, 'end': 100, 'type': 'radial',
                    'center_offset_x_percent': 20, 'applied_to': 'outline', 'merge_mode': 'multiply', 'freeze': True}


async def test_drop_shadow_is_a_mutation_with_postchecks_and_kind_none_needs_no_merge_mode(typed_policy, binding):
    args = {'page_index': 1, 'static_ids': [1001], 'kind': 'shadow', 'type': 'bottom', 'opacity': 80, 'feather': 15,
            'offset_x_mm': 3, 'offset_y_mm': -4, 'color': {'model': 'rgb', 'r': 0, 'g': 0, 'b': 0},
            'feather_type': 'outside', 'feather_edge': 'linear', 'merge_mode': 'multiply', 'fade': 30}
    operation = await typed_policy.prepare('corel_apply_drop_shadow', args, binding)
    assert operation.arguments['document_id'] == binding.document_id and operation.corel_request_id
    assert operation.required_postchecks == ('corel_inspect_document',)
    assert 'corel_preview' not in operation.required_postchecks
    assert (await typed_policy.classify(operation, binding)).decision == 'allow'
    changed = binding.model_copy(update={'document_id': 'fixture-a'})
    assert (await typed_policy.classify(operation, changed)).decision == 'deny'
    removal = await typed_policy.prepare('corel_apply_drop_shadow',
                                         {'page_index': 1, 'static_ids': [1001], 'kind': 'none'}, binding)
    assert removal.required_postchecks == ('corel_inspect_document',)
    assert 'merge_mode' not in removal.arguments and 'type' not in removal.arguments
    assert (await typed_policy.classify(removal, binding)).decision == 'allow'
    assert args['fade'] == 30


async def test_union_schema_keeps_geometry_and_frozen_document_with_postchecks(typed_policy, typed_catalog, binding):
    args = {'action': 'move', 'page_index': 2, 'static_ids': [1001], 'dx_mm': 5, 'dy_mm': 7}
    operation = await typed_policy.prepare('corel_transform_shapes', args, binding)
    assert operation.arguments['document_id'] == binding.document_id
    assert operation.arguments['page_index'] == 2 and operation.corel_request_id
    assert operation.required_postchecks == ('corel_inspect_document',)
    assert 'corel_preview' not in operation.required_postchecks
    actual = next(tool for tool in typed_catalog if tool.name == operation.tool).input_schema
    assert not list(Draft202012Validator(actual).iter_errors(operation.arguments))
    assert (await typed_policy.classify(operation, binding)).decision == 'allow'
    changed = binding.model_copy(update={'document_id': 'fixture-a'})
    assert (await typed_policy.classify(operation, changed)).decision == 'deny'
    assert args == {'action': 'move', 'page_index': 2, 'static_ids': [1001], 'dx_mm': 5, 'dy_mm': 7}


async def test_read_only_and_layout_have_conservative_request_ids(typed_policy, binding):
    for tool, args in [('corel_inspect_curve', {'page_index': 1, 'static_id': 1001}),
                       ('corel_find_text', {'page_index': 1, 'query': 'Ёж', 'case_sensitive': True}),
                       ('corel_preflight', {'page_index': 1, 'static_ids': [1001], 'checks': [{'kind': 'text_present'}]})]:
        operation = await typed_policy.prepare(tool, args, binding)
        assert operation.corel_request_id is None and not operation.required_postchecks
    layout = await typed_policy.prepare('corel_layout_shapes', {'page_index': 1, 'static_ids': [1001]}, binding)
    assert layout.corel_request_id and layout.required_postchecks == ('corel_inspect_document',)
    with pytest.raises(AgentError):
        await typed_policy.prepare('corel_layout_shapes', {'page_index': 1, 'static_ids': [1001], 'dry_run': False}, binding)
    with pytest.raises(AgentError):
        await typed_policy.prepare('corel_edit_curve', {'page_index': 1, 'static_id': 1001, 'action': 'close', 'subpath_index': 1}, binding)


async def test_import_hash_size_and_identity_are_bound_by_host_and_rechecked(typed_policy, binding, tmp_path):
    source = tmp_path / 'Ёж.svg'
    source.write_text('<svg xmlns="http://www.w3.org/2000/svg"/>', encoding='utf-8')
    args = {'path': str(source), 'format': 'svg', 'page_index': 1, 'layer_id': 'layer', 'x_mm': 0, 'y_mm': 0}
    operation = await typed_policy.prepare('corel_import', args, binding)
    assert operation.arguments['sha256'] == hashlib.sha256(source.read_bytes()).hexdigest()
    assert operation.arguments['size_bytes'] == source.stat().st_size and operation.file_fingerprint
    assert (await typed_policy.classify(operation, binding)).decision == 'allow'
    source.write_text('changed', encoding='utf-8')
    assert (await typed_policy.classify(operation, binding)).decision == 'deny'
    for field, value in [('sha256', '0' * 64), ('size_bytes', 12)]:
        with pytest.raises(AgentError) as caught:
            await typed_policy.prepare('corel_import', {**args, field: value}, binding)
        assert caught.value.code == 'BINDING_OVERRIDE'


async def test_disk_analysis_and_verified_copy_respect_file_identity(typed_policy, binding, tmp_path):
    source = tmp_path / 'пример.cdr'
    source.write_bytes(b'fixture')
    destination = tmp_path / 'копия.cdr'
    context = binding.model_copy(update={'document_id': None, 'new_document': True})
    args = {'path': str(source)}
    analysis = await typed_policy.prepare('corel_analyze_cdr', args, context)
    assert analysis.corel_request_id is None and not analysis.required_postchecks
    assert 'document_id' not in analysis.arguments
    assert analysis.arguments['source_sha256'] == hashlib.sha256(source.read_bytes()).hexdigest()
    copy = {**args, 'source_sha256': analysis.arguments['source_sha256'], 'copy_to': str(destination)}
    op = await typed_policy.prepare('corel_open_document', copy, context)
    assert (await typed_policy.classify(op, context)).decision == 'allow'
    destination.touch()
    assert (await typed_policy.classify(op, context)).decision == 'deny'
    source.write_bytes(b'changed')
    assert (await typed_policy.classify(analysis, context)).decision == 'deny'
    with pytest.raises(AgentError, match='CDR'):
        await typed_policy.prepare('corel_open_document', copy, context)


async def test_old_prepared_code_is_readable_but_denied_even_with_current_digest(typed_policy, binding):
    from corel_agent.contracts import PreparedOperation
    operation = PreparedOperation(operation_id=new_id(), run_id=binding.run_id, tool='corel_execute_vba',
                                  arguments={'code': 'historical'}, digest='0' * 64)
    operation = operation.model_copy(update={'digest': Policy.operation_digest(operation)})
    assert (await typed_policy.classify(operation, binding)).decision == 'deny'
