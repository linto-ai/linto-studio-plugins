'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `ALTER TYPE "enum_sessions_visibility" ADD VALUE IF NOT EXISTS 'user-public';`
    );
  },

  async down(queryInterface) {
    // PostgreSQL cannot remove an ENUM value: unshare the sessions instead.
    await queryInterface.sequelize.query(
      `UPDATE "sessions" SET "visibility" = 'user' WHERE "visibility"::text = 'user-public';`
    );
  },
};
