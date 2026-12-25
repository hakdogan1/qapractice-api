-- api: used by the service. writer: SQL practice by hand. reader: automated tests.
GRANT USAGE ON SCHEMA public TO qapractice_api, qapractice_writer, qapractice_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO qapractice_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO qapractice_api, qapractice_writer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO qapractice_api, qapractice_writer;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA internal FROM PUBLIC;
GRANT USAGE ON SCHEMA internal TO qapractice_api;
GRANT SELECT ON internal.changes, internal.last_reset TO qapractice_api;
GRANT EXECUTE ON FUNCTION internal.reset_data() TO qapractice_api;
