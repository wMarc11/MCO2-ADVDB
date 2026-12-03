-- Local-only helper: create the two shard databases on the same MySQL server.
-- Run this AFTER common.sql. It clones the table structures that common.sql
-- created in stadvdb_mco2.
--
-- This file is only for running all three nodes on one computer. On the real
-- VMs, each VM has its own MySQL server and uses the database name
-- stadvdb_mco2.

CREATE DATABASE IF NOT EXISTS stadvdb_artemis CHARACTER SET utf8mb4;
CREATE DATABASE IF NOT EXISTS stadvdb_athena CHARACTER SET utf8mb4;

CREATE TABLE IF NOT EXISTS stadvdb_artemis.trips
  LIKE stadvdb_mco2.trips;
CREATE TABLE IF NOT EXISTS stadvdb_artemis.outbox
  LIKE stadvdb_mco2.outbox;
CREATE TABLE IF NOT EXISTS stadvdb_artemis.replication_log
  LIKE stadvdb_mco2.replication_log;
CREATE TABLE IF NOT EXISTS stadvdb_artemis.node_state
  LIKE stadvdb_mco2.node_state;

CREATE TABLE IF NOT EXISTS stadvdb_athena.trips
  LIKE stadvdb_mco2.trips;
CREATE TABLE IF NOT EXISTS stadvdb_athena.outbox
  LIKE stadvdb_mco2.outbox;
CREATE TABLE IF NOT EXISTS stadvdb_athena.replication_log
  LIKE stadvdb_mco2.replication_log;
CREATE TABLE IF NOT EXISTS stadvdb_athena.node_state
  LIKE stadvdb_mco2.node_state;
