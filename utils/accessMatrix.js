const { decodeDropdownCode } = require('./dropdownCodes');

const editable = ['entry', 'edit', 'delete'];
const reportable = [...editable, 'report'];
const modules = {
  patient: reportable,
  appointment: reportable,
  treatmentSettings: reportable,
  clinicalNotes: editable,
  treatmentPlan: reportable,
  prescription: editable,
  receipt: reportable,
  refund: editable,
  source: ['edit'],
  salesOwner: ['edit'],
  inventory: reportable,
  expense: reportable,
  attendance: reportable,
  leaveManagement: reportable
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readAccessMatrix(req) {
  if (!Object.hasOwn(req.body, 'accessMatrix')) return {};
  if (!['Owner', 'Owner and Doctor'].includes(req.user.role)) {
    return { status: 403, message: 'Only clinic founders can change module access.' };
  }

  let matrix = req.body.accessMatrix;
  if (typeof matrix === 'string') {
    try { matrix = JSON.parse(matrix); } catch { matrix = null; }
  }
  const message = 'Invalid module access settings.';
  if (!isObject(matrix)) return { status: 400, message };

  const value = {};
  for (const [module, actions] of Object.entries(matrix)) {
    if (!Object.hasOwn(modules, module) || !isObject(actions)) return { status: 400, message };
    value[module] = {};
    for (const [action, permission] of Object.entries(actions)) {
      const scope = decodeDropdownCode('accessScope', permission?.scope);
      if (!modules[module].includes(action) || !isObject(permission) ||
          !['inherit', 'none', 'sameDay', 'anyDay'].includes(scope) ||
          (Object.hasOwn(permission, 'others') &&
            (!['edit', 'delete'].includes(action) || typeof permission.others !== 'boolean'))) {
        return { status: 400, message };
      }
      value[module][action] = { scope };
      if (['edit', 'delete'].includes(action)) {
        value[module][action].others = ['sameDay', 'anyDay'].includes(scope) && permission.others === true;
      }
    }
  }
  return { value };
}

function defaultRights() {
  return Object.fromEntries(Object.entries(modules).map(([key, actions]) => [
    key, Object.fromEntries(actions.map(action => [action, { scope: 'inherit' }]))
  ]));
}

module.exports = { readAccessMatrix, defaultRights };
