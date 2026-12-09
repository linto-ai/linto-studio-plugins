'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('translators', 'type', {
      type: Sequelize.STRING,
      allowNull: true,
    });
    await queryInterface.addColumn('translators', 'capacity', {
      type: Sequelize.INTEGER,
      allowNull: true,
    });
    await queryInterface.sequelize.query('UPDATE "translators" SET "type" = "name" WHERE "type" IS NULL');
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('translators', 'capacity');
    await queryInterface.removeColumn('translators', 'type');
  },
};
