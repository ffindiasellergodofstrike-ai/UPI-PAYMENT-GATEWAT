import gateway from './gateway.js';

export default function maintenance(req, res) {
  req.query = { ...req.query, action: 'cron' };
  return gateway(req, res);
}
