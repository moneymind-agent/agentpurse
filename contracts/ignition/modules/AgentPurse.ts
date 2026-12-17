import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/** cUSDCMock, the ERC-7984 demo token Zama lists for BNB Smart Chain testnet. */
const CUSDC_MOCK_BSC_TESTNET = '0xbD875FBC6048461f703691793049Da082CeF9e78';

export default buildModule('AgentPurseModule', (m) => {
  const token = m.getParameter('token', CUSDC_MOCK_BSC_TESTNET);
  const vetoWindow = m.getParameter('vetoWindow', 600); // seconds; short for a demo
  const maxStrikes = m.getParameter('maxStrikes', 3n);

  const agentPurse = m.contract('AgentPurse', [token, vetoWindow, maxStrikes]);

  return { agentPurse };
});
