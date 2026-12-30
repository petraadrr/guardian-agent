// token terkait / access key bocor yang masih aktif (4) > key dieksploitasi (3) > key bocor (2) > instance idle / cloud_cost (1)
const PRIORITY = { related: 4, cloud_key: 4, exploited: 3, leak: 2, idle: 1, cloud_cost: 1 };

function priorityOf(kind) {
  if (!(kind in PRIORITY)) throw new Error(`Jenis insiden tidak dikenal: ${kind}`);
  return PRIORITY[kind];
}

// Gerbang wajib: production atau kredensial bersama selalu butuh izin manusia.
function needsApproval(project) {
  return project.env !== 'dev' || project.shared !== 0;
}

module.exports = { priorityOf, needsApproval };
