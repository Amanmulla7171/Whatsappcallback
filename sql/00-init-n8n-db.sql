-- Creates the dedicated PostgreSQL database for n8n (replacing SQLite) on fresh container init
SELECT 'CREATE DATABASE n8n_engine'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'n8n_engine')\gexec
