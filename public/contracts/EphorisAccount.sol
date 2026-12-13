// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title EphorisAccount
/// @notice A guarded wallet for AI agents on Elysium.
///         An agent can only move funds with a verdict OK signed by Ephoris for that exact call.
///         The owner keeps full control at all times (ownerExecute), so funds can never be locked,
///         even if Ephoris goes offline. The Ephoris signer cannot move anything on its own:
///         it only approves a call that an authorized agent already wants to make.
contract EphorisAccount {
    address public owner;
    address public ephor;
    uint256 public nonce;
    bool public agentsFrozen;
    mapping(address => bool) public isAgent;

    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address account,address to,uint256 value,bytes32 dataHash,uint256 nonce,uint256 deadline)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    event Executed(address indexed by, address indexed to, uint256 value, bytes32 dataHash, uint256 nonce);
    event OwnerExecuted(address indexed to, uint256 value, bytes32 dataHash);
    event AgentSet(address indexed agent, bool allowed);
    event AgentsFrozen(bool frozen);
    event EphorSet(address indexed ephor);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotAgent();
    error Frozen();
    error Expired();
    error BadSignature();
    error SelfCall();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _owner, address _ephor) {
        if (_owner == address(0) || _ephor == address(0)) revert ZeroAddress();
        owner = _owner;
        ephor = _ephor;
        emit OwnerSet(_owner);
        emit EphorSet(_ephor);
    }

    receive() external payable {}

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("EPHORIS"), keccak256("1"), block.chainid, address(this)));
    }

    function permitDigest(address to, uint256 value, bytes32 dataHash, uint256 _nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, address(this), to, value, dataHash, _nonce, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice Agent (or owner) runs a call that Ephoris sealed OK. One permit, one call, one nonce.
    function execute(address to, uint256 value, bytes calldata data, uint256 deadline, bytes calldata signature)
        external
        returns (bytes memory result)
    {
        if (msg.sender != owner) {
            if (!isAgent[msg.sender]) revert NotAgent();
            if (agentsFrozen) revert Frozen();
        }
        if (block.timestamp > deadline) revert Expired();
        if (to == address(this)) revert SelfCall();
        uint256 n = nonce;
        bytes32 dataHash = keccak256(data);
        if (_recover(permitDigest(to, value, dataHash, n, deadline), signature) != ephor) revert BadSignature();
        nonce = n + 1;
        result = _call(to, value, data);
        emit Executed(msg.sender, to, value, dataHash, n);
    }

    /// @notice Owner escape hatch: no permit needed. Withdraw, revoke approvals, anything.
    function ownerExecute(address to, uint256 value, bytes calldata data) external onlyOwner returns (bytes memory result) {
        result = _call(to, value, data);
        emit OwnerExecuted(to, value, keccak256(data));
    }

    function setAgent(address agent, bool allowed) external onlyOwner {
        if (agent == address(0)) revert ZeroAddress();
        isAgent[agent] = allowed;
        emit AgentSet(agent, allowed);
    }

    function freezeAgents(bool frozen) external onlyOwner {
        agentsFrozen = frozen;
        emit AgentsFrozen(frozen);
    }

    function setEphor(address _ephor) external onlyOwner {
        if (_ephor == address(0)) revert ZeroAddress();
        ephor = _ephor;
        emit EphorSet(_ephor);
    }

    function setOwner(address _owner) external onlyOwner {
        if (_owner == address(0)) revert ZeroAddress();
        owner = _owner;
        emit OwnerSet(_owner);
    }

    // NFTs sent with safeTransfer are accepted
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return this.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == 0x150b7a02 || id == 0x4e2312e0;
    }

    function _call(address to, uint256 value, bytes calldata data) private returns (bytes memory result) {
        bool ok;
        (ok, result) = to.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }
}
