'use strict';

const component = (id, name, members, children = [], relations = [], entities = []) => ({
  component_id: id, name, description: name + ' description', can_expand: children.length > 0,
  file_methods: members, key_entities: entities, components: children, components_relations: relations
});
const relation = (src_id, dst_id, label, key_edges = []) => ({
  src_id, dst_id, relation: label, is_static: true, key_edges
});
const file = methods => ({ content_hash: 'file-hash', module_hash: 'module-hash', methods });
const method = (start, end, id) => [start, end, 'FUNCTION', 'method-hash', id];
const analysis = {
  metadata: {
    format_version: 'v1', generated_at: '2026-01-01', repo_name: 'example', depth_level: 3,
    file_coverage_summary: { total_files: 8, analyzed: 7, not_analyzed: 1, not_analyzed_by_reason: { other: 1 } }
  },
  description: 'Example runtime',
  files: {
    'web/handlers.js': file({ outer: method(1, 20, 'outer'), inner: method(4, 12, 'inner') }),
    'web/a.js': file({ a: method(1, 5, 'a') }),
    'web/b.js': file({ b: method(1, 5, 'b') }),
    'api/routes.js': file({ route: method(8, 15, 'route') }),
    'api/model.js': file({ record: method(1, 9, 'record') }),
    'tools/run.js': file({ run: method(1, 9, 'run') }),
    'web-other/uncovered.js': file({ task: method(1, 5, 'task') })
  },
  components: [
    component('11', 'Tools', ['run', 'task']),
    component('10', 'Split helpers', ['a', 'b', 'record']),
    component('2', 'Cross-system', null, [
      component('2.2', 'API routes', ['route']),
      component('2.1', 'Web handlers', null, [
        component('2.1.10', 'Inner handler', ['inner']),
        component('2.1.2', 'Outer handler', ['outer'], [], [], [
          { qualified_name: 'outer', reference_file: 'web/handlers.js', reference_start_line: 1, reference_end_line: 20 },
          { qualified_name: 'unlocated', reference_file: null, reference_start_line: null, reference_end_line: null }
        ])
      ])
    ], [relation('2.1', '2.2', 'calls API', [['inner', 'route', 'Nested rationale']])])
  ],
  components_relations: [
    relation('2.1.10', '11', 'runs tool', [['inner', 'run']]),
    relation('2.1.10', '2.2', 'dispatches', [['inner', 'route', 'Root rationale']]),
    relation('2', '11', 'invokes tooling'),
    relation('2.2', '2.1.10', 'replies'),
    relation('2.1.2', '2.2', 'documents endpoint')
  ],
  edges: [
    ['outer', 'inner', [[8, 10]]],
    ['route', 'inner', [[12, 4]]],
    ['inner', 'run', [[9, 6]]],
    ['inner', 'route', [[7, 2]], 'Calls the endpoint']
  ]
};

const runtimeId = name => 'box:@runtime/' + name;
const box = (name, kind, title, code = [], children = []) =>
  ({ id: runtimeId(name), level: 0, kind, title, code, children });
const site = (file, line) => ({ file, line });
const flow = (from, to, kind, label, evidence) => ({ from: runtimeId(from), to: runtimeId(to), kind, label, evidence });
const model = {
  meta: { runtimeDetected: true },
  nodes: [box('web', 'app', 'Web app'), box('user', 'actor', 'User', ['web/handlers.js']),
    box('store', 'store', 'Data store'), box('api', 'service', 'API service')],
  edges: [
    flow('web', 'api', 'http', 'Request', [site('web/handlers.js', 5), site('web/handlers.js', 35)]),
    flow('api', 'store', 'db', 'Read', [site('api/routes.js', 9)]),
    flow('user', 'web', 'runs', 'Uses', [site('web/handlers.js', 2)])
  ]
};

module.exports = { analysis, model, box, runtimeId, site, flow };
