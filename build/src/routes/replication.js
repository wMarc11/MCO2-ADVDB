const express = require('express');
const router = express.Router();
const controller = require('../controllers/replication_controller');

router.post(['/insert', '/records/insert'], controller.wrap(controller.insertRecord));
router.post(['/update', '/records/update'], controller.wrap(controller.updateRecord));
router.post(['/delete', '/records/delete'], controller.wrap(controller.deleteRecord));
router.get(['/read', '/records/read'], controller.wrap(controller.readRecord));

module.exports = router;
