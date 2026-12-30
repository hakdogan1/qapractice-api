-- Docker only: creates the users, the database "qapractice", its tables and the demo data.
-- PostgreSQL runs this file once, at the first start. The passwords are public and only for practice.
CREATE ROLE qapractice_owner NOLOGIN;
CREATE ROLE qapractice_api LOGIN PASSWORD 'local-api';
CREATE ROLE qapractice_writer LOGIN PASSWORD 'local-writer';
CREATE ROLE qapractice_reader LOGIN PASSWORD 'local-reader';
CREATE DATABASE qapractice OWNER qapractice_owner;
REVOKE ALL ON DATABASE qapractice FROM PUBLIC;
GRANT CONNECT ON DATABASE qapractice TO qapractice_api, qapractice_writer, qapractice_reader;

\connect qapractice
ALTER SCHEMA public OWNER TO qapractice_owner;
\ir /sql/schema.sql
\ir /sql/seed.sql
\ir /sql/grants.sql
SELECT internal.reset_data();
