'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const table of ['channels', 'channelTemplates']) {
        await queryInterface.addColumn(table, 'hotwords', {
          type: Sequelize.JSON,
          allowNull: true,
        }, { transaction });
      }
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const table of ['channels', 'channelTemplates']) {
        await queryInterface.removeColumn(table, 'hotwords', { transaction });
      }
    });
  },
};
